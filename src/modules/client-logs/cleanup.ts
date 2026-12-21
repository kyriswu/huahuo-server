import type pg from 'pg';
import { DomainError } from '../identity/store.js';
import type { StoragePort } from '../storage/port.js';
import { withUploadLock } from '../storage/upload-session.js';
import type { TemporaryUploadStore } from '../storage/temporary-uploads.js';

// The row stays durable until the original version has been removed. Expired
// rows disappear from admin reads immediately, including while OSS is offline.
export async function cleanExpiredClientLogs(pool: pg.Pool, storage: StoragePort, bucket: string, uploads: TemporaryUploadStore) {
  const due = await pool.query<{ resource_id: string }>(
    'SELECT resource_id FROM client_logs WHERE cleanup_after<=now() ORDER BY cleanup_after,log_id LIMIT 20');
  const failures: string[] = [];
  for (const { resource_id: id } of due.rows) {
    try {
      await withUploadLock(pool, id, async client => {
        const log = (await client.query<{ storage_bucket: string; object_version: string }>(
          'SELECT storage_bucket,object_version FROM client_logs WHERE resource_id=$1 AND expires_at<=now() AND cleanup_after<=now()', [id])).rows[0];
        if (!log) return;
        if (log.storage_bucket !== bucket) throw new Error('CLIENT_LOG_STORAGE_MISMATCH');
        await uploads.forget(id);
        try {
          await storage.remove(id, log.object_version);
        } catch (error) {
          // A previous attempt may have deleted the version before losing its response.
          const code = (error as { code?: string })?.code;
          if (code !== 'NoSuchKey' && code !== 'NoSuchVersion') throw error;
        }
        await client.query('DELETE FROM client_logs WHERE resource_id=$1 AND object_version=$2', [id, log.object_version]);
      });
    } catch (error) {
      if (error instanceof DomainError && error.code === 'UPLOAD_BUSY') continue;
      failures.push(id);
      await pool.query("UPDATE client_logs SET cleanup_after=now()+interval '5 minutes' WHERE resource_id=$1 AND cleanup_after<=now()", [id]);
    }
  }
  return failures;
}
