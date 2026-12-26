import type pg from 'pg';
import { DomainError } from '../../lib/domain-error.js';
import { enqueueIntent, event, taskEventFieldsSql, taskEventSql, terminal, type QueueName, type TaskRow } from './model.js';
import { afterCommit } from '../identity/store.js';
import { currentApplicationMetrics } from '../../plugins/metrics.js';

export type TerminalOutcome =
  | { state: 'succeeded'; resultId: string; result?: {digest:string;byteCount:number} }
  | { state: 'failed'; errorCode: string; retryable: boolean }
  | { state: 'cancelled'; errorCode?: string };

// The caller holds the task row lock in both recovery and direct takeover.
export const abandonRunningAttemptSql = `UPDATE task_attempts SET state='abandoned',finished_at=now()
  WHERE task_id=$1 AND attempt_no=$2 AND state='running'`;
// Superseded rows are inert. Only the Scheduler owns the delivery lease columns.
export const supersedeOpenDeliveriesSql = `UPDATE task_outbox SET status='superseded'
  WHERE task_id=$1 AND status IN ('pending','delivering')`;

/** Recheck the live lease after obtaining the row lock, using database wall time. */
export async function lockOwnedAttemptTx(tx: Pick<pg.Client,'query'>, attempt: {
  task: { id: string }; version: number; attempt: number; owner: string; signal?: AbortSignal;
}) {
  if (attempt.signal?.aborted) return;
  const result = await tx.query<TaskRow>(`WITH locked AS MATERIALIZED (
    SELECT * FROM tasks WHERE id=$1 FOR UPDATE
  ) SELECT * FROM locked WHERE state='running' AND version=$2 AND attempt_no=$3
    AND lease_owner=$4 AND lease_until>clock_timestamp()`,
  [attempt.task.id, attempt.version, attempt.attempt, attempt.owner]);
  return attempt.signal?.aborted ? undefined : result.rows[0];
}

/**
 * Finish a local stage and make the next queue eligible in the caller's artifact
 * transaction. The next claim uses the same retry budget, result and reservation.
 */
export async function handoffTaskTx(tx: pg.PoolClient, attempt: {
  task: Pick<TaskRow, 'id' | 'queue'>; owner: string; version: number; attempt: number; signal?: AbortSignal;
}, nextQueue: QueueName) {
  if (attempt.task.queue === nextQueue) throw new DomainError(409, 'TASK_QUEUE_UNCHANGED');
  const task = await lockOwnedAttemptTx(tx, attempt);
  if (!task || task.cancel_requested_at) throw new DomainError(409, 'TASK_STATE_CHANGED');

  await tx.query(`UPDATE tasks SET queue=$2, state='queued', version=version+1,
    lease_owner=NULL, lease_until=NULL, available_at=now(), error_code=NULL, retryable=false,
    pending_document_node_id=NULL, resume_count=resume_count+1 WHERE id=$1`, [task.id, nextQueue]);
  await tx.query(`UPDATE task_attempts SET state='succeeded', finished_at=now()
    WHERE task_id=$1 AND attempt_no=$2`, [task.id, attempt.attempt]);
  await enqueueIntent(tx, task.id);
  await event(tx, task.id);
}

/** Caller locks the task row. Optional database effects share the transaction; no billing policy lives here. */
export async function finalizeTaskTx(tx: pg.PoolClient, task: TaskRow, outcome: TerminalOutcome,
  effect?: (tx: pg.PoolClient) => Promise<unknown>) {
  if (terminal(task.state)) throw new DomainError(409, 'TASK_ALREADY_TERMINAL');
  if (outcome.state !== 'succeeded' && task.external_state !== 'none') throw new DomainError(409, 'TASK_EXTERNAL_OUTCOME_UNKNOWN');
  // Worker-owned results and their attempts are committed with the terminal
  // transition. Some callers already have a result in another domain table.
  const result = outcome.state === 'succeeded' ? outcome.result : undefined;
  const resultCtes = result ? `, stored_result AS (
    INSERT INTO task_results(id,task_id,attempt_no,digest,byte_count)
    SELECT $5,id,attempt_no,$8,$9 FROM changed_task
  ), completed_attempt AS (
    UPDATE task_attempts a SET state='succeeded',error_code=NULL,finished_at=now()
    FROM changed_task t WHERE a.task_id=t.id AND a.attempt_no=t.attempt_no
  )` : '';
  const params:unknown[] = [task.id,task.version,task.state,outcome.state,
    outcome.state === 'succeeded' ? outcome.resultId : null,
    outcome.state === 'succeeded' ? null : outcome.errorCode ?? null,
    outcome.state === 'failed' && outcome.retryable];
  if(result)params.push(result.digest,result.byteCount);
  const updated = await tx.query<{elapsed_seconds:number}>(taskEventSql(`changed_task AS (
    UPDATE tasks SET state=$4,version=version+1,lease_owner=NULL,lease_until=NULL,
    available_at=now(),result_id=$5,error_code=$6,retryable=$7,
    cancel_requested_at=CASE WHEN $4='cancelled' THEN coalesce(cancel_requested_at,now()) ELSE cancel_requested_at END,
    ${taskEventFieldsSql}
    WHERE id=$1 AND version=$2 AND state=$3
    RETURNING id,event_sequence,state,kind,external_reference,attempt_no,
      extract(epoch FROM clock_timestamp()-created_at)::double precision AS elapsed_seconds
  ), superseded AS (
    ${supersedeOpenDeliveriesSql} AND EXISTS(SELECT 1 FROM changed_task)
  )${resultCtes}`),params);
  if (updated.rowCount !== 1) throw new DomainError(409, 'TASK_STATE_CHANGED');
  // Both the event and its notifications roll back if an effect fails.
  if (effect) await effect(tx);
  const metrics=currentApplicationMetrics(),elapsed=updated.rows[0]?.elapsed_seconds;
  if(metrics?.recordTaskTerminal&&typeof elapsed==='number'&&Number.isFinite(elapsed)&&elapsed>=0){
    afterCommit(tx,async()=>{metrics.recordTaskTerminal?.(task.kind,outcome.state,elapsed);});
  }
}
