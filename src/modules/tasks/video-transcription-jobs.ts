import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { AppConfig } from '../../config/config.js';
import { BillingService } from '../billing/service.js';
import { requireVideoResource, touchVideoAsset } from '../content-assets/video-transcription.js';
import { enqueueRecordingTranscription } from '../funasr/recording-transcription.js';
import { transcriptionQueue } from '../funasr/store.js';
import { DomainError, transaction } from '../identity/store.js';
import type { StoragePort } from '../storage/port.js';
import { attachResource } from '../storage/references.js';
import { findUploadedObject, withUploadLock } from '../storage/upload-session.js';
import type { TaskEngine } from './engine.js';
import type { Attempt } from './execution.js';
import { lockOwnedAttemptTx } from './lifecycle.js';
import { hash } from './model.js';
import { lockCurrentVideoJob } from './video-preparation-state.js';
import { prepareVideoResourceAudio, videoAudioIdentity } from './video-resource-audio.js';

const permanentMediaErrors = new Set(['AUDIO_EXTRACTION_FAILED','AUDIO_OBJECT_IDENTITY_MISMATCH',
  'AUDIO_OUTPUT_SIZE_INVALID','VIDEO_RESOURCE_INPUT_INVALID','VIDEO_RESOURCE_SIZE_MISMATCH','VIDEO_RESOURCE_VERSION_UNAVAILABLE',
  'NoSuchKey','NoSuchVersion','PreconditionFailed']);

export class VideoTranscriptionJobs {
  constructor(private readonly pool: pg.Pool, private readonly config: AppConfig, private readonly storage: StoragePort,
    private readonly prepare: typeof prepareVideoResourceAudio = prepareVideoResourceAudio) {}

  async execute(attempt: Attempt, engine: Pick<TaskEngine,'finish'|'fail'>) {
    const { task } = attempt;
    const userId = task.user_id;
    const bucket = this.config.storageAliyunOss?.bucket;
    if (!userId || this.config.storageDriver !== 'aliyun-oss' || !bucket) return engine.fail(attempt,'AUDIO_STORAGE_NOT_CONFIGURED',false);

    try {
      const input = await transaction(this.pool, async tx => {
        if (!await lockOwnedAttemptTx(tx,attempt)) return;
        const job = await lockCurrentVideoJob(tx,task);
        if (!job) throw new DomainError(409,'VIDEO_SOURCE_CHANGED');
        const source = await this.source(tx,userId,job.source_resource_id,job.source_version,bucket);
        return { sourceKey: source.object_key, sourceVersion: job.source_version,
          sourceBytes: Number(source.size_bytes), outputKey: job.audio_resource_id };
      });
      if (!input) return false;
      const identity = videoAudioIdentity(input);
      const output = await this.prepare(this.storage,input,attempt.signal ?? AbortSignal.timeout(60 * 60_000),{
        // Hold the per-object session lock only for publication. The lease can renew during the PUT.
        publish: operation => withUploadLock(this.pool,input.outputKey,async client => {
          const owned = await client.query(`WITH owned AS MATERIALIZED (
              SELECT id,state,version,attempt_no,lease_owner,lease_until FROM tasks WHERE id=$1 FOR SHARE
            ) UPDATE video_transcription_jobs j SET output_identity=$5,output_bucket=$6 FROM owned t
            WHERE j.task_id=t.id AND t.state='running' AND t.version=$2 AND t.attempt_no=$3
              AND t.lease_owner=$4 AND t.lease_until>clock_timestamp()
              AND (j.output_identity IS NULL OR (j.output_identity=$5 AND j.output_bucket=$6))`,
          [task.id,attempt.version,attempt.attempt,attempt.owner,identity,bucket]);
          if (!owned.rowCount) throw new DomainError(409,'VIDEO_ATTEMPT_SUPERSEDED');
          const object = await operation();
          await client.query('UPDATE video_transcription_jobs SET output_version=$2 WHERE task_id=$1',[task.id,object.version]);
          return object;
        },client => { attempt.heartbeatClient = client; }),
      });
      return await engine.finish(attempt,hash(input.outputKey),output.sizeBytes,async tx => {
        if (!(await tx.query("SELECT id FROM users WHERE id=$1 AND status='active' AND deleted_at IS NULL FOR UPDATE",[userId])).rowCount) {
          throw new DomainError(409,'VIDEO_SOURCE_CHANGED');
        }
        const job = await lockCurrentVideoJob(tx,task);
        if (!job || job.audio_resource_id !== output.objectKey) throw new DomainError(409,'VIDEO_SOURCE_CHANGED');
        const source = await this.source(tx,userId,job.source_resource_id,job.source_version,bucket);
        if (source.object_key !== input.sourceKey || Number(source.size_bytes) !== input.sourceBytes) throw new DomainError(409,'VIDEO_SOURCE_CHANGED');

        const quota = await tx.query(`UPDATE users SET storage_used_bytes=storage_used_bytes+$2::bigint
          WHERE id=$1 AND storage_used_bytes+storage_reserved_bytes+$2::bigint <= $3::bigint`,
        [userId,output.sizeBytes,this.config.storageQuotaBytes]);
        if (!quota.rowCount) throw new DomainError(409,'STORAGE_QUOTA_EXCEEDED');
        await tx.query(`INSERT INTO resources(resource_id,user_id,file_name,mime_type,size_bytes,object_key,object_version,storage_driver,storage_bucket,status)
          VALUES($1,$2,$3,'audio/wav',$4,$1,$5,'aliyun-oss',$6,'ready')`,
        [output.objectKey,userId,source.file_name.replace(/\.[^.]*$/u,'') + '.wav',output.sizeBytes,output.version,bucket]);
        await tx.query(`INSERT INTO storage_reservations(reservation_id,user_id,resource_key,requested_bytes,confirmed_bytes,status,expires_at)
          VALUES($1,$2,$3,$4,$4,'confirmed',now())`,[randomUUID(),userId,'resource:' + output.objectKey,output.sizeBytes]);
        const ref = await tx.query(`INSERT INTO content_asset_resource_refs(content_asset_id,resource_id,ref_order,usage)
          SELECT $1,$2,coalesce(max(ref_order),-1)+1,'original' FROM content_asset_resource_refs
          WHERE content_asset_id=$1 HAVING count(*)<1000`,[job.asset_id,output.objectKey]);
        if (!ref.rowCount) throw new DomainError(409,'CONTENT_ASSET_RESOURCE_REFS_INVALID');
        await attachResource(tx,userId,output.objectKey,'content_asset',job.asset_id);
        const parentInput = task.input_id ? (await tx.query<{body:string}>(
          'SELECT body FROM task_inputs WHERE id=$1 AND user_id=$2 AND workspace_id IS NULL',[task.input_id,userId])).rows[0] : undefined;
        const waitForVoiceprint = parentInput !== undefined && JSON.parse(parentInput.body).waitForVoiceprint === true;
        const asr = this.config.funAsr?.role === 'worker'
          ? transcriptionQueue(job.asr_credits,new BillingService(this.pool,this.config),waitForVoiceprint) : undefined;
        const status = await enqueueRecordingTranscription(tx,{userId,traceId:task.trace_id},
          {assetId:job.asset_id,rawRevisionId:job.raw_revision_id,resourceId:output.objectKey,language:'auto'},asr);
        await touchVideoAsset(tx,userId,job.asset_id,status);
      });
    } catch (error) {
      if (error instanceof DomainError) return engine.fail(attempt,error.code,error.statusCode >= 500 || error.code === 'UPLOAD_BUSY');
      const code = error instanceof Error ? error.message : '';
      const storageCode = (error as {code?: string} | null)?.code;
      if (permanentMediaErrors.has(code) || (storageCode && permanentMediaErrors.has(storageCode))) {
        return engine.fail(attempt,/^(AUDIO|VIDEO)_/u.test(code) ? code : 'VIDEO_RESOURCE_UNAVAILABLE',false);
      }
      throw error;
    }
  }

  private async source(tx: pg.PoolClient, user: string, id: string, version: string, bucket: string) {
    const source = await requireVideoResource(tx,user,id,bucket);
    if (source.object_version !== version) throw new DomainError(409,'VIDEO_SOURCE_CHANGED');
    return source;
  }

  async cleanUnregisteredAudio(limit: number) {
    const bucket = this.config.storageAliyunOss?.bucket;
    const { rows } = await this.pool.query<{task_id: string; audio_resource_id: string}>(`WITH due AS (
        SELECT task_id FROM video_transcription_jobs WHERE cleanup_after<=now() AND output_bucket=$1
        ORDER BY cleanup_after,task_id LIMIT $2 FOR UPDATE SKIP LOCKED
      ) UPDATE video_transcription_jobs j SET cleanup_after=now()+interval '5 minutes' FROM due
      WHERE j.task_id=due.task_id RETURNING j.task_id,j.audio_resource_id`, [bucket,limit]);
    const failures: string[] = [];
    for (const job of rows) {
      try {
        await withUploadLock(this.pool,job.audio_resource_id,async client => {
          const pending = (await client.query<{output_identity: string; output_version: string|null; await_publication: boolean}>(`
            SELECT j.output_identity,j.output_version,t.updated_at + interval '7 days' > now() AS await_publication
            FROM video_transcription_jobs j JOIN tasks t ON t.id=j.task_id
            WHERE j.task_id=$1 AND j.cleanup_after IS NOT NULL AND j.output_bucket=$2
              AND t.state IN ('cancelled','failed')
              AND NOT EXISTS (SELECT 1 FROM resources r WHERE r.resource_id=j.audio_resource_id)`,[job.task_id,bucket])).rows[0];
          if (!pending) return;
          const object = await findUploadedObject(this.storage,job.audio_resource_id);
          if (object) {
            if (object.uploadSessionId !== pending.output_identity) throw new Error('AUDIO_OBJECT_IDENTITY_MISMATCH');
            await client.query('UPDATE video_transcription_jobs SET output_version=$2 WHERE task_id=$1',[job.task_id,object.version]);
            await this.storage.remove(job.audio_resource_id,object.version);
          } else if (!pending.output_version && pending.await_publication) {
            // A PUT may have reached OSS before its publisher lost the session/response.
            // Recheck a missing object daily for seven days from the terminal event.
            await client.query("UPDATE video_transcription_jobs SET cleanup_after=now()+interval '1 day' WHERE task_id=$1",[job.task_id]);
            return;
          } else if (pending.output_version?.startsWith('oss-version:')) {
            await this.storage.remove(job.audio_resource_id,pending.output_version);
          }
          await client.query('UPDATE video_transcription_jobs SET cleanup_after=NULL WHERE task_id=$1',[job.task_id]);
        });
      } catch { failures.push(job.task_id); }
    }
    return failures;
  }
}
