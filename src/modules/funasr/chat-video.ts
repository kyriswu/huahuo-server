import type pg from 'pg';
import { DomainError } from '../identity/store.js';
import type { StoragePort } from '../storage/port.js';
import { findUploadedObject, withUploadLock } from '../storage/upload-session.js';
import type { Attempt } from '../tasks/execution.js';
import { prepareVideoResourceAudio, videoAudioIdentity } from '../tasks/video-resource-audio.js';

export const invalidChatVideo = new Set([
  'AUDIO_EXTRACTION_FAILED', 'AUDIO_OUTPUT_SIZE_INVALID', 'AUDIO_OBJECT_IDENTITY_MISMATCH',
  'VIDEO_RESOURCE_INPUT_INVALID', 'VIDEO_RESOURCE_SIZE_MISMATCH', 'VIDEO_RESOURCE_VERSION_UNAVAILABLE',
]);

export async function prepareChatVideo(pool: pg.Pool, storage: StoragePort, a: Attempt,
  driver: string, bucket: string | undefined, prepare = prepareVideoResourceAudio) {
  const { rows: [source] } = await pool.query<{ object_key: string; object_version: string; size_bytes: string }>(`
    SELECT r.object_key,r.object_version,r.size_bytes FROM chat_attachment_contents c
    JOIN resources r USING(user_id,resource_id,object_version)
    WHERE c.task_id=$1 AND c.user_id=$2 AND r.status='ready' AND r.storage_driver=$3
      AND r.storage_bucket IS NOT DISTINCT FROM $4`, [a.task.id,a.task.user_id,driver,bucket ?? null]);
  if (!source) throw new DomainError(404,'FUNASR_RESOURCE_UNAVAILABLE');
  const outputKey = a.task.id;
  const input = { sourceKey: source.object_key, sourceVersion: source.object_version,
    sourceBytes: Number(source.size_bytes), outputKey };
  const identity = videoAudioIdentity(input);
  const object = await prepare(storage,input,a.signal ?? AbortSignal.timeout(60 * 60_000),{
    publish: async operation => withUploadLock(pool,outputKey,async client => {
      const reserved = await client.query(`WITH owned AS MATERIALIZED (
        SELECT id,state,version,attempt_no,lease_owner,lease_until,cancel_requested_at FROM tasks WHERE id=$1 FOR SHARE
      ) UPDATE funasr_jobs j SET chat_audio_identity=$5 FROM owned t
      WHERE j.task_id=t.id AND j.chat_media_kind='video' AND t.state='running'
        AND t.version=$2 AND t.attempt_no=$3 AND t.lease_owner=$4 AND t.lease_until>clock_timestamp()
        AND t.cancel_requested_at IS NULL AND (j.chat_audio_identity IS NULL OR j.chat_audio_identity=$5)
        AND EXISTS (SELECT 1 FROM chat_attachment_contents c JOIN resources r USING(user_id,resource_id,object_version)
          WHERE c.task_id=t.id AND c.user_id=$6 AND r.status='ready')`,
      [outputKey,a.version,a.attempt,a.owner,identity,a.task.user_id]);
      if (!reserved.rowCount) throw new DomainError(409,'CHAT_VIDEO_ATTEMPT_SUPERSEDED');
      return operation();
    },client => { a.heartbeatClient = client; }),
  });
  const published = await pool.query(`WITH owned AS MATERIALIZED (
    SELECT id,state,version,attempt_no,lease_owner,lease_until,cancel_requested_at FROM tasks WHERE id=$1 FOR SHARE
  ) UPDATE funasr_jobs j SET chat_audio_version=$6,chat_audio_bytes=$7,chat_audio_ready_at=now() FROM owned t
  WHERE j.task_id=t.id AND j.chat_audio_identity=$5 AND t.state='running'
    AND t.version=$2 AND t.attempt_no=$3 AND t.lease_owner=$4 AND t.lease_until>clock_timestamp()
    AND t.cancel_requested_at IS NULL`, [outputKey,a.version,a.attempt,a.owner,identity,object.version,object.sizeBytes]);
  if (!published.rowCount) throw new DomainError(409,'CHAT_VIDEO_ATTEMPT_SUPERSEDED');
}

export async function collectChatVideoAudio(pool: pg.Pool, storage: StoragePort, signal?: AbortSignal) {
  const { rows } = await pool.query<{task_id:string;chat_audio_identity:string}>(`
    SELECT j.task_id,j.chat_audio_identity FROM funasr_jobs j JOIN tasks t ON t.id=j.task_id
    WHERE chat_audio_identity IS NOT NULL AND t.state IN ('succeeded','failed','cancelled')
    ORDER BY t.updated_at,j.task_id LIMIT 32`);
  const failures = await Promise.allSettled(rows.map(async row => {
    if (signal?.aborted) return;
    await withUploadLock(pool,row.task_id,async client => {
      const object = await findUploadedObject(storage,row.task_id);
      if (object) {
        if (object.uploadSessionId !== row.chat_audio_identity) throw new Error('AUDIO_OBJECT_IDENTITY_MISMATCH');
        await storage.remove(row.task_id,object.version);
      }
      await client.query(`UPDATE funasr_jobs SET chat_audio_identity=NULL,chat_audio_version=NULL,chat_audio_bytes=NULL
        WHERE task_id=$1 AND chat_audio_identity=$2`, [row.task_id,row.chat_audio_identity]);
    }).catch(error => { if (!(error instanceof DomainError && error.code === 'UPLOAD_BUSY')) throw error; });
  }));
  const errors = failures.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
  if (errors.length) throw new AggregateError(errors,'CHAT_VIDEO_AUDIO_CLEANUP_FAILED');
}
