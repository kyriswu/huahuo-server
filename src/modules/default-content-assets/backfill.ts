import type pg from 'pg';
import { checksum, type OriginalStore, uploadOriginal } from './originals.js';

// Process immutable files, including disabled and historical versions. Network I/O
// stays outside database transactions. A lost acknowledgement is safe to retry.
export async function backfillDefaultOriginals(pool: pg.Pool, store: OriginalStore) {
  let migrated = 0;
  let resources = 0;
  for (;;) {
    const { rows: [row] } = await pool.query<{
      id: string; mime_type: string; file_bytes: Buffer; size_bytes: number; content_sha256: string;
    }>(`SELECT id,mime_type,file_bytes,size_bytes,content_sha256 FROM default_content_asset_files
        WHERE file_bytes IS NOT NULL ORDER BY id LIMIT 1`);
    if (!row) break;
    if (row.size_bytes !== row.file_bytes.length || checksum(row.file_bytes) !== row.content_sha256) {
      throw new Error('DEFAULT_ORIGINAL_SOURCE_INVALID');
    }
    const file = await uploadOriginal(store, row.id, row.mime_type, row.file_bytes);
    const result = await pool.query(`UPDATE default_content_asset_files SET oss_bucket=$2,oss_key=$3,oss_sha256=$4,oss_size_bytes=$5,file_bytes=NULL
      WHERE id=$1 AND file_bytes IS NOT NULL AND content_sha256=$4 AND size_bytes=$5`,
    [row.id, file.bucket, file.key, file.digest, row.size_bytes]);
    migrated += result.rowCount ?? 0;
  }
  // The shared file is authoritative during and after the batched handle update.
  for (;;) {
    const result = await pool.query(`WITH batch AS (
      SELECT r.resource_id FROM resources r JOIN default_content_asset_files f ON f.id=r.default_asset_file_id
      WHERE r.storage_driver='postgres' AND f.oss_bucket=$1 LIMIT 500
    ) UPDATE resources r SET storage_driver='shared-oss' FROM batch b
      WHERE r.resource_id=b.resource_id AND r.storage_driver='postgres'`, [store.config.bucket]);
    if (!result.rowCount) break;
    resources += result.rowCount;
  }
  const { rows: [check] } = await pool.query(`SELECT
    EXISTS (SELECT FROM default_content_asset_files WHERE file_bytes IS NOT NULL OR oss_bucket IS DISTINCT FROM $1) OR
    EXISTS (SELECT FROM resources r LEFT JOIN default_content_asset_files f ON f.id=r.default_asset_file_id
      WHERE r.default_asset_file_id IS NOT NULL AND (f.id IS NULL OR r.storage_driver <> 'shared-oss')) OR
    EXISTS (SELECT FROM default_content_asset_versions v LEFT JOIN default_content_asset_files f ON f.id=v.file_id
      WHERE v.file_id IS NOT NULL AND f.id IS NULL) AS incomplete`, [store.config.bucket]);
  if (check.incomplete) throw new Error('DEFAULT_ORIGINAL_BACKFILL_INCOMPLETE');
  return { migrated, resources };
}
