import type pg from 'pg';
import { touchVideoAsset } from '../content-assets/video-transcription.js';
import type { TaskRow } from './model.js';

export interface VideoPreparationJob {
  asset_id: string;
  source_resource_id: string;
  source_version: string;
  raw_revision_id: string;
  audio_resource_id: string;
  asr_credits: number;
}

/** The account owns the asset. Every edit or delete of its parts/refs takes the asset row lock. */
export async function lockCurrentVideoJob(tx: pg.PoolClient, task: TaskRow) {
  const job = (await tx.query<VideoPreparationJob>(`SELECT j.asset_id,j.source_resource_id,j.source_version,
      j.raw_revision_id,j.audio_resource_id,j.asr_credits
    FROM video_transcription_jobs j JOIN content_assets a ON a.content_asset_id=j.asset_id
    WHERE j.task_id=$1 AND a.user_id=$2 AND a.source_kind='video' AND a.source_id=j.source_resource_id::text
      AND a.asset_kind='audio' AND a.state='active' AND a.processing_status='processing'
    FOR UPDATE OF a`, [task.id,task.user_id])).rows[0];
  if (!job) return;
  // Use a fresh snapshot after acquiring the asset lock.
  const current = await tx.query(`SELECT 1 FROM content_asset_parts p
    WHERE p.content_asset_id=$1 AND p.part='raw' AND p.part_revision_id=$2
      AND EXISTS (SELECT 1 FROM content_asset_resource_refs WHERE content_asset_id=$1 AND usage='source-video' AND resource_id=$3)
      AND NOT EXISTS (SELECT 1 FROM content_asset_resource_refs WHERE content_asset_id=$1 AND usage='original')`,
  [job.asset_id,job.raw_revision_id,job.source_resource_id]);
  if (current.rowCount) return job;
}

/** Worker, scheduler exhaustion and user cancellation share the task's terminal transaction. */
export async function failVideoPreparationTx(tx: pg.PoolClient, task: TaskRow) {
  await tx.query(`UPDATE video_transcription_jobs SET cleanup_after=now()
    WHERE task_id=$1 AND output_identity IS NOT NULL`, [task.id]);
  const job = await lockCurrentVideoJob(tx,task);
  if (job) await touchVideoAsset(tx,task.user_id!,job.asset_id,'failed');
}
