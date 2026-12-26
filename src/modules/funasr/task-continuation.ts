import type pg from 'pg';
import { recordTranscriptionLog } from './transcription-log.js';
import { enqueueIntent, funAsrTaskKind, isFunAsrTask, type TaskRow } from '../tasks/model.js';

export const funAsrContinuationSql = `t.kind='${funAsrTaskKind}' AND t.external_reference='funasr:'||t.id::text`;

// A cancelled transcription without an owner waits for its own receipt or
// scheduled continuation instead of repeatedly passing through expired recovery.
export const funAsrRecoverySql = `t.state='running' OR t.kind<>'${funAsrTaskKind}' OR t.lease_owner IS NOT NULL`;

export function resumesFunAsr(task: TaskRow) {
  return isFunAsrTask(task) && task.attempt_no > 0 &&
    ['waiting_external', 'reconciling', 'cancel_requested'].includes(task.state);
}

export async function recordFunAsrTerminalTx(tx: pg.PoolClient, task: TaskRow) {
  await recordTranscriptionLog(tx, task.id);
  // Parent cancellation can hold the parent lock while waiting for this child.
  // Scheduler repairs a missed wake-up after the child commits.
  const waiting = await tx.query<{link_task_id:string}>(`SELECT p.link_task_id FROM link_media_parts p
    JOIN tasks parent ON parent.id=p.link_task_id AND parent.user_id=$2 AND parent.state='waiting_external'
    WHERE p.asr_task_id=$1 FOR UPDATE OF parent SKIP LOCKED`,[task.id,task.user_id]);
  if (waiting.rows[0]) await enqueueIntent(tx,waiting.rows[0].link_task_id);
}
