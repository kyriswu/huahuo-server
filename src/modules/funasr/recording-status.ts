import type pg from 'pg';
import { Type } from '@sinclair/typebox';
import { originalAudioCandidatesSql } from '../content-assets/original-audio.js';
import { Id, Strict } from '../identity/schemas.js';
import { terminal, type TaskState } from '../tasks/model.js';

export const recordingOutlineKind = 'content-asset.recording-outline';
export const outlineReference = (assetId: string, revision: string) => 'recording-outline:' + assetId + ':' + revision;
export type RecordingAction = 'start' | 'retry';
type Phase = 'pending' | 'preparing_audio' | 'transcribing' | 'outlining' | 'completed' | 'failed';
export interface RecordingProcessingStatus {
  stage: Phase;
  failedStage: 'audio_preparation' | 'transcription' | 'outline' | null;
  errorCode: string | null;
  allowedActions: RecordingAction[];
  taskId: string | null;
  outlineRunId: string | null;
}

const nullableId = Type.Union([Id,Type.Null()]);
const recorderStages = [Type.Literal('pending'),Type.Literal('transcribing'),Type.Literal('outlining'),Type.Literal('completed'),Type.Literal('failed')];
const recorderFailures = [Type.Null(),Type.Literal('transcription'),Type.Literal('outline')];
const processingFields = {
  errorCode: Type.Union([Type.Null(),Type.String()]),
  allowedActions: Type.Array(Type.Union([Type.Literal('start'),Type.Literal('retry')])),
  taskId: nullableId,outlineRunId: nullableId,
};
export const RecordingProcessingSchema = Type.Object({
  stage:Type.Union(recorderStages),failedStage:Type.Union(recorderFailures),...processingFields,
},Strict);
export const AssetProcessingSchema = Type.Object({
  stage:Type.Union([...recorderStages,Type.Literal('preparing_audio')]),
  failedStage:Type.Union([...recorderFailures,Type.Literal('audio_preparation')]),...processingFields,
},Strict);

interface Row {
  id: string; has_text: boolean; outline_safe_to_retry: boolean; asr_can_retry: boolean | null;
  prepare_task: string | null; prepare_state: TaskState | null; prepare_error: string | null; prepare_retryable: boolean;
  asr_applied: boolean; source_current: boolean; corrected: boolean;
  asr_state: TaskState | null; asr_task: string | null; asr_error: string | null;
  outline_state: TaskState | null; outline_task: string | null; outline_error: string | null; run_id: string | null;
}

function status(row: Row): RecordingProcessingStatus {
  const result: RecordingProcessingStatus = {
    stage: 'pending', failedStage: null, errorCode: null, allowedActions: ['start'], taskId: null, outlineRunId: null,
  };
  if (row.prepare_task && row.asr_applied) return {...result,stage:'completed',taskId:row.asr_task,allowedActions:[]};
  // A correction advances raw without creating a new automatic outline task.
  // Do not offer another recording run merely because its old task key changed.
  if (row.corrected && !row.outline_task) return {...result,stage:'completed',allowedActions:[]};
  if (row.prepare_task && !row.source_current) return {...result,stage:'failed',taskId:row.asr_task ?? row.prepare_task,
    failedStage:row.asr_task ? 'transcription' : 'audio_preparation',errorCode:'VIDEO_SOURCE_CHANGED',allowedActions:[]};
  if (row.prepare_task && !row.asr_task) {
    const failed = row.prepare_state === 'failed' || row.prepare_state === 'cancelled';
    return {...result,stage:failed ? 'failed' : 'preparing_audio',taskId:row.prepare_task,
      failedStage:failed ? 'audio_preparation' : null,errorCode:failed ? row.prepare_error ?? 'VIDEO_PREPARATION_FAILED' : null,
      allowedActions:failed && (row.prepare_retryable || row.prepare_state === 'cancelled') ? ['retry'] : []};
  }
  const outline = !row.prepare_task && row.has_text;
  const state = outline ? row.outline_state : row.asr_state;
  if (!state) return result;
  result.taskId = outline ? row.outline_task : row.asr_task;
  result.allowedActions = [];
  if (outline && row.run_id) {
    result.stage = 'completed';
    result.outlineRunId = row.run_id;
  } else if (terminal(state)) {
    result.stage = 'failed';
    result.failedStage = outline ? 'outline' : 'transcription';
    result.errorCode = (outline ? row.outline_error : row.asr_error) ?? 'RECORDING_PROCESSING_FAILED';
    if (outline ? row.outline_safe_to_retry : row.asr_can_retry) {
      result.allowedActions = ['retry'];
    }
  } else result.stage = outline ? 'outlining' : 'transcribing';
  return result;
}

export async function readRecordingProcessingBatch(tx: pg.PoolClient, userId: string, ids: readonly string[]) {
  const result = new Map<string, RecordingProcessingStatus>();
  if (!ids.length) return result;
  const { rows } = await tx.query<Row>({name:'recording_processing_by_asset',text:`SELECT a.content_asset_id AS id,
       a.source_kind='recorder_card' AND a.processing_status='ready' AND EXISTS (
         SELECT 1 FROM content_asset_audio_transcripts tr
         WHERE tr.content_asset_id=a.content_asset_id AND tr.content_revision>0
       ) AS corrected,
       asr.can_retry AND CASE WHEN a.source_kind='recorder_card' AND asr.state IN ('failed','cancelled') AND trim(p.content_markdown)=''
         THEN (SELECT count(*)=1 FROM (${originalAudioCandidatesSql('a.content_asset_id', 'a.user_id')}) original_audio)
         ELSE true END AS asr_can_retry,
      v.id AS prepare_task,v.state AS prepare_state,v.error_code AS prepare_error,v.retryable AS prepare_retryable,asr.applied AS asr_applied,
      EXISTS (SELECT 1 FROM content_asset_resource_refs ref JOIN resources r ON r.resource_id=ref.resource_id
        WHERE ref.content_asset_id=a.content_asset_id AND ref.usage='source-video' AND r.resource_id=v.source_resource_id
          AND r.user_id=a.user_id AND r.status='ready' AND r.object_version=v.source_version AND a.source_id=v.source_resource_id::text) AS source_current,
      trim(p.content_markdown) <> '' AS has_text, asr.id AS asr_task, asr.state AS asr_state, asr.error_code AS asr_error,
      outline.id AS outline_task, outline.state AS outline_state, outline.error_code AS outline_error,
      CASE WHEN run.state='succeeded' THEN run.id END AS run_id,
      (run.id IS NULL OR (run.state='failed' AND run.error_code='RECORDING_OUTLINE_PROVIDER_REJECTED')) AS outline_safe_to_retry
    FROM content_assets a JOIN content_asset_parts p ON p.content_asset_id=a.content_asset_id AND p.part='raw'
    LEFT JOIN LATERAL (SELECT t.id,t.state,t.error_code,t.retryable,j.raw_revision_id,j.audio_resource_id,j.source_resource_id,j.source_version
      FROM video_transcription_jobs j JOIN tasks t ON t.id=j.task_id AND t.user_id=a.user_id
      WHERE j.asset_id=a.content_asset_id AND t.kind='content-asset.prepare-video-audio'
      ORDER BY t.created_at DESC,t.id DESC LIMIT 1) v ON true
    LEFT JOIN LATERAL (SELECT t.id,t.state,t.error_code,(j.asset_applied AND j.transcript IS NOT NULL) AS applied,
        CASE
          WHEN t.error_code='FUNASR_ORIGINAL_AUDIO_UNAVAILABLE' THEN false
          WHEN j.upload_attempts=0 OR j.event_id IS NOT NULL THEN true
          WHEN j.finished_at IS NULL THEN false
          -- A submitted recording without a receipt needs a settled local failure.
          WHEN a.source_kind='recorder_card' AND t.state='failed'
            THEN t.external_state='none' AND j.transcript IS NULL AND NOT j.asset_applied
          ELSE j.remote_task_id IS NULL AND (
            coalesce(j.error_code,'') IN ('FUNASR_PROVIDER_HTTP_ERROR','FUNASR_UPLOAD_INVALID')
            OR (j.base_url IS NULL AND coalesce(j.error_code,'')='FUNASR_COMPUTE_TIMEOUT'))
        END AS can_retry FROM funasr_jobs j JOIN tasks t ON t.id=j.task_id
      WHERE j.asset_id=a.content_asset_id AND j.raw_revision_id=coalesce(v.raw_revision_id,p.part_revision_id) AND t.user_id=a.user_id
      AND (v.id IS NULL OR j.resource_id=v.audio_resource_id)
      ORDER BY t.created_at DESC,t.id DESC LIMIT 1) asr ON true
    LEFT JOIN LATERAL (SELECT t.* FROM tasks t WHERE t.user_id=a.user_id AND t.kind='content-asset.recording-outline'
      AND t.external_reference='recording-outline:'||a.content_asset_id::text||':'||p.part_revision_id::text
      ORDER BY t.created_at DESC,t.id DESC LIMIT 1) outline ON true
    LEFT JOIN ai_template_runs run ON run.id=outline.id AND run.user_id=a.user_id
    WHERE a.content_asset_id=ANY($1::uuid[]) AND a.user_id=$2 AND a.asset_kind='audio'
      AND a.state='active' AND (a.source_kind='recorder_card' OR (v.id IS NOT NULL AND (
        (v.raw_revision_id=p.part_revision_id AND a.processing_status IN ('processing','failed'))
        OR (asr.applied AND a.processing_status='ready'))))`, values:[ids,userId]});
  for (const row of rows) result.set(row.id, status(row));
  return result;
}

export async function readRecordingProcessing(tx: pg.PoolClient, userId: string, assetId: string) {
  return (await readRecordingProcessingBatch(tx, userId, [assetId])).get(assetId);
}
