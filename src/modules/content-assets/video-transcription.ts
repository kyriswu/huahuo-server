import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { AppConfig } from '../../config/config.js';
import { resolveTraceId } from '../../lib/trace.js';
import { DomainError, type Scope } from '../identity/store.js';
import { enqueueIntent, event, newTaskMaxAttempts, videoPreparationKind } from '../tasks/model.js';
import type { ContentAssetResourceRef } from './content-asset-images.js';
import { advanceContentCursor } from './content-cursor.js';

export interface VideoTranscriptionInput { sourceKind: 'home_upload'; videoResourceId: string; title?: string; folderId?: string | null }

export function videoAssetTitle(explicit: string | undefined, fileName: string) {
  if (explicit === undefined) return [...fileName.trim()].slice(0,240).join('').trim() || '视频转写';
  if (typeof explicit !== 'string' || !explicit.trim() || [...explicit].length > 240 || explicit.includes('\u0000') || /[\uD800-\uDFFF]/u.test(explicit)) {
    throw new DomainError(400,'VIDEO_TITLE_INVALID');
  }
  return explicit.trim();
}

export function videoAdmission(config?: AppConfig) {
  if (config?.funAsr?.role !== 'api-server') throw new DomainError(503, 'RECORDING_TRANSCRIPTION_UNAVAILABLE');
  if (config.storageDriver !== 'aliyun-oss' || !config.storageAliyunOss) throw new DomainError(503, 'AUDIO_STORAGE_NOT_CONFIGURED');
  return { bucket: config.storageAliyunOss.bucket, credits: config.funAsr.taskCredits };
}

export async function requireVideoResource(tx: pg.PoolClient, userId: string, resourceId: string, bucket: string) {
  const source = (await tx.query<{
    file_name: string; mime_type: string; size_bytes: string; object_key: string; object_version: string; storage_driver: string; storage_bucket: string | null;
  }>(`SELECT file_name,mime_type,size_bytes,object_key,object_version,storage_driver,storage_bucket FROM resources
    WHERE resource_id=$1 AND user_id=$2 AND status='ready'
      AND EXISTS (SELECT 1 FROM users WHERE id=$2 AND status='active' AND deleted_at IS NULL)`, [resourceId,userId])).rows[0];
  if (!source) throw new DomainError(404, 'RESOURCE_NOT_FOUND');
  if (!['video/mp4','video/quicktime'].includes(source.mime_type.toLowerCase())) throw new DomainError(400, 'VIDEO_TYPE_UNSUPPORTED');
  if (BigInt(source.size_bytes) > 2n * 1024n ** 3n) throw new DomainError(413, 'VIDEO_INPUT_TOO_LARGE');
  if (source.storage_driver !== 'aliyun-oss' || source.storage_bucket !== bucket || !source.object_version) {
    throw new DomainError(409, 'RESOURCE_STORAGE_MISMATCH');
  }
  return source;
}

export async function enqueueVideoPreparation(tx: pg.PoolClient, scope: Scope, assetId: string, rawRevisionId: string,
  sourceId: string, sourceVersion: string, credits: number, defaultTitle: string | undefined) {
  const taskId = randomUUID();
  // The same file name can also be a title explicitly chosen by the user.
  await tx.query('INSERT INTO task_inputs(id,user_id,body) VALUES($1,$2,$3)',[taskId,scope.userId,JSON.stringify({waitForVoiceprint:true,defaultTitle})]);
  await tx.query(`INSERT INTO tasks(id,user_id,kind,queue,state,trace_id,max_attempts,created_at,input_id)
    VALUES($1,$2,$3,'transcription','queued',$4,$5,clock_timestamp(),$1)`, [taskId,scope.userId,videoPreparationKind,resolveTraceId(scope.traceId),newTaskMaxAttempts()]);
  await tx.query(`INSERT INTO video_transcription_jobs(task_id,asset_id,source_resource_id,source_version,raw_revision_id,audio_resource_id,asr_credits)
    VALUES($1,$2,$3,$4,$5,$6,$7)`, [taskId,assetId,sourceId,sourceVersion,rawRevisionId,randomUUID(),credits]);
  await enqueueIntent(tx,taskId);
  await event(tx,taskId);
  return taskId;
}

export async function preserveVideoRefs(tx: pg.PoolClient, assetId: string, refs: ContentAssetResourceRef[]) {
  const job = (await tx.query<{source_resource_id: string; original: string | null}>(`
    SELECT j.source_resource_id,r.resource_id AS original FROM video_transcription_jobs j
    JOIN tasks t ON t.id=j.task_id
    LEFT JOIN resources r ON r.resource_id=j.audio_resource_id AND r.user_id=t.user_id
    WHERE j.asset_id=$1 ORDER BY t.created_at DESC,t.id DESC LIMIT 1`, [assetId])).rows[0];
  // Older assets could use a free-form video sourceKind without a preparation job.
  if (!job) return;
  const expected = ['source-video/' + job.source_resource_id];
  if (job.original) expected.unshift('original/' + job.original);
  const systemRefs = refs.filter(ref => ref.usage === 'source-video' || ref.usage === 'original')
    .map(ref => ref.usage + '/' + ref.resourceId.toLowerCase()).sort();
  if (expected.length !== systemRefs.length || expected.some((ref,i) => ref !== systemRefs[i])) {
    throw new DomainError(409, 'VIDEO_RESOURCE_REFS_IMMUTABLE');
  }
}

/** Caller has fenced the current source, raw revision and task under the asset lock. */
export async function touchVideoAsset(tx: pg.PoolClient, userId: string, assetId: string, status: 'processing' | 'failed') {
  const revision = randomUUID();
  const previous = (await tx.query<{content_asset_revision_id: string; content_asset_revision: string}>(`
    WITH previous AS MATERIALIZED (
      SELECT content_asset_revision_id,content_asset_revision FROM content_assets
      WHERE content_asset_id=$1 AND user_id=$2 AND state='active' AND asset_kind='audio'
        AND EXISTS (SELECT 1 FROM video_transcription_jobs j WHERE j.asset_id=content_assets.content_asset_id AND j.source_resource_id::text=content_assets.source_id) FOR UPDATE
    ) UPDATE content_assets a SET processing_status=$3,content_asset_revision_id=$4,updated_at=now(),
      content_asset_revision=previous.content_asset_revision+1,
      etag=format('"content-asset-%s-%s"',a.content_asset_id,previous.content_asset_revision+1)
      FROM previous WHERE a.content_asset_id=$1 RETURNING previous.*`, [assetId,userId,status,revision])).rows[0];
  if (!previous) throw new DomainError(409,'VIDEO_SOURCE_CHANGED');
  const version = Number(previous.content_asset_revision);
  await advanceContentCursor(tx,userId,'content_asset',assetId,'updated',false,revision,version + 1,previous.content_asset_revision_id,version);
}
