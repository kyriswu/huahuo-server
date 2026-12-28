import { loadConfig } from '../config/config.js';
import { poolFor } from '../plugins/dependencies.js';
import { backfillDefaultOriginals } from '../modules/default-content-assets/backfill.js';
import { originalStore } from '../modules/default-content-assets/originals.js';

const config = loadConfig('migrate', { ...process.env, DEFAULT_ASSET_OSS_BACKFILL: 'true' });
const pool = poolFor(config);
try {
  const store = originalStore(config);
  if (!store) throw new Error('DEFAULT_ORIGINAL_OSS_REQUIRED');
  const { rows: [summary] } = await pool.query(`SELECT current_database() AS database, count(*) AS files,
    count(file_bytes) AS pending, coalesce(sum(size_bytes) FILTER (WHERE file_bytes IS NOT NULL),0) AS bytes,
    count(*) FILTER (WHERE oss_bucket IS NOT NULL AND oss_bucket <> $1) AS wrong_bucket
    FROM default_content_asset_files`, [store.config.bucket]);
  const target = [summary.database, store.config.bucket, store.config.keyPrefix ?? ''].join('/');
  console.log(JSON.stringify({ target, ...summary }));
  if (process.argv.length > 2) {
    if (process.argv.length !== 4 || process.argv[2] !== '--apply' || process.argv[3] !== target || summary.wrong_bucket !== '0') {
      throw new Error('DEFAULT_ORIGINAL_TARGET_MISMATCH');
    }
    console.log(JSON.stringify(await backfillDefaultOriginals(pool, store)));
  }
} catch (error) {
  const code = error instanceof Error && /^DEFAULT_ORIGINAL_[A-Z_]+$/.test(error.message) ? error.message : 'DEFAULT_ORIGINAL_BACKFILL_FAILED';
  console.error(JSON.stringify({ code }));
  process.exitCode = 1;
} finally {
  await pool.end();
}
