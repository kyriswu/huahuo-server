import { enrollmentKind } from '../voiceprint/model.js';
import type pg from 'pg';
import { createHash } from 'node:crypto';
import {currentRuntimeConfig} from '../runtime-settings/service.js';
import { captureTraceContext, normalizeTraceContext, type TraceCarrier } from '../../observability/telemetry.js';
import { queues, type QueueName } from './task-policy.js';
export { queues, type QueueName } from './task-policy.js';
export type TaskState = 'queued'|'running'|'retry_scheduled'|'waiting_external'|'reconciling'|'cancel_requested'|'succeeded'|'failed'|'cancelled';
export interface TaskRow {
 voiceprint_failure_since?:Date|null; voiceprint_failures?:number;
 id:string; user_id:string|null; workspace_id:string|null; kind:string; queue:QueueName|'voiceprint'; input_id:string|null;
 state:TaskState; version:number; attempt_no:number; resume_count:number;max_attempts:number; lease_owner:string|null;
 reservation_id:string|null;trace_id:string;trace_context:TraceCarrier|null;
 lease_until:Date|null; external_state:'none'|'submitted'|'unknown'; result_id:string|null;
 external_reference?:string|null; cancel_requested_at?:Date|null;
 error_code:string|null; retryable:boolean; event_sequence:number; created_at:Date; updated_at:Date;
}
export const terminal = (s:TaskState) => ['succeeded','failed','cancelled'].includes(s);
export const funAsrTaskKind = 'content-asset.transcribe';
export const videoPreparationKind = 'content-asset.prepare-video-audio';
export const funAsrTaskReference = (taskId:string) => 'funasr:'+taskId;
export const isFunAsrTask = (t:TaskRow) => t.kind===funAsrTaskKind&&t.external_reference===funAsrTaskReference(t.id);
// Capture policy only on INSERT; redelivery must preserve the task's original limit.
export const newTaskMaxAttempts = () => currentRuntimeConfig()?.taskPolicy.maxAttempts ?? 3;
export const retryDelay = (attempt:number, random=Math.random) => {const p=currentRuntimeConfig()?.taskPolicy;return Math.min(p?.retryMaxMs??60000,(p?.retryBaseMs??1000)*2**Math.min(attempt,20))*(0.75+random()*0.5);};
export const hash = (text:string) => createHash('sha256').update(text).digest('hex');
export const taskEventFieldsSql = 'event_sequence=event_sequence+1,updated_at=now()';

// The changed_task CTE returns the updated state and sequence. Persist the
// event and queue notifications in that same statement and transaction.
export function taskEventSql(changes:string) {
 return `WITH ${changes}, recorded_event AS (
   INSERT INTO task_events(task_id,sequence,state)
   SELECT id,event_sequence,state FROM changed_task RETURNING task_id
  ), notified AS MATERIALIZED (
   SELECT t.id,pg_notify('task_events',t.id::text),
    CASE WHEN t.kind='processing.node-start' AND starts_with(t.external_reference,'node-start:')
     THEN pg_notify('processing_node_events',substring(t.external_reference FROM length('node-start:')+1))
    END AS node_notification
   FROM changed_task t JOIN recorded_event r ON r.task_id=t.id
  ) SELECT t.* FROM changed_task t JOIN notified n ON n.id=t.id`;
}
export async function event(tx:pg.PoolClient,id:string) {
 await tx.query(taskEventSql(`changed_task AS (
  UPDATE tasks SET ${taskEventFieldsSql} WHERE id=$1 RETURNING id,event_sequence,state,kind,external_reference
 )`),[id]);
}
export async function enqueueIntent(tx:pg.PoolClient,taskIds:string | readonly string[],delayMs=0) {
 const ids=typeof taskIds==='string'?[taskIds]:taskIds;
 if(!ids.length)return;
 const carrier=normalizeTraceContext(captureTraceContext());
 // Serialize wake-ups with terminal transitions even when a caller has not
 // already locked the task. A contended row is rechecked before insertion.
 // A child settling under its own lock should pick up a parent with SKIP LOCKED.
 // Scheduler repair covers missed parent wake-ups.
 await tx.query(`WITH eligible AS MATERIALIZED (
   SELECT id,queue FROM tasks WHERE id=ANY($1::uuid[]) AND state NOT IN ('succeeded','failed','cancelled') ORDER BY id FOR UPDATE
  ), producer_context AS (
   UPDATE tasks SET trace_context=$3::jsonb
   WHERE id IN (SELECT id FROM eligible) AND attempt_no=0 AND trace_context IS NULL AND $3::jsonb IS NOT NULL
   RETURNING id
  ) INSERT INTO task_outbox(id,task_id,available_at)
  SELECT gen_random_uuid(),id,now()+$2*interval '1 millisecond' FROM eligible WHERE queue=ANY($4::text[])
  ON CONFLICT(task_id) WHERE status IN ('pending','delivering') DO UPDATE SET available_at=least(task_outbox.available_at,excluded.available_at)`,[ids,delayMs,carrier.traceparent?JSON.stringify(carrier):null,queues]);
}
export const linkExtractionKind = 'content-asset.link-extract';
export const titleGenerationKind = 'content-asset.generate-title';
export const initialOutlineKind = 'content-asset.initial-outline';
export const initialOutlineReference = (assetId: string, rawRevision: string) => `initial-outline:${assetId}:${rawRevision}`;
export const extractOriginalKind = 'content-asset.extract-original';
export const fileDocumentParseKind = 'file-document.parse';
export const linkOutlineKind = 'content-asset.link-outline';
export const linkOutlineReference = (assetId: string, rawRevision: string) => `link-outline:${assetId}:${rawRevision}`;
export const insightKind = 'content-asset.insight';
export const positioningKind = 'basic-positioning.analyze';
// Keep retired tag jobs visible in their owner’s task history.
export const accountAssetTaskKinds = [titleGenerationKind,positioningKind,enrollmentKind,initialOutlineKind,extractOriginalKind,fileDocumentParseKind,insightKind,linkOutlineKind,linkExtractionKind,'content-asset.tag-extract','kb.content-asset-index','kb.content-asset-cleanup',funAsrTaskKind,videoPreparationKind,'content-asset.recording-outline'];
export function taskDto(t:TaskRow) {
 return {taskId:t.id,taskType:t.kind,state:t.state,...(accountAssetTaskKinds.includes(t.kind)?{}:{workspaceId:t.workspace_id}),version:t.version,
  attempt:t.attempt_no-t.resume_count,resultId:t.result_id,createdAt:t.created_at.toISOString(),updatedAt:t.updated_at.toISOString(),
  ...(t.error_code||t.state==='cancelled'?{error:{code:t.error_code??'TASK_CANCELLED',userMessage:t.state==='cancelled'?'任务已取消':'任务暂未完成',retryable:t.retryable}}:{})};
}
