import { funAsrTaskKind, isFunAsrTask, type TaskRow } from '../tasks/model.js';

export const funAsrContinuationSql = `t.kind='${funAsrTaskKind}' AND t.external_reference='funasr:'||t.id::text`;

// A cancelled transcription without an owner waits for its own receipt or
// scheduled continuation instead of repeatedly passing through expired recovery.
export const funAsrRecoverySql = `t.state='running' OR t.kind<>'${funAsrTaskKind}' OR t.lease_owner IS NOT NULL`;

export function resumesFunAsr(task: TaskRow) {
  return isFunAsrTask(task) && task.attempt_no > 0 &&
    ['waiting_external', 'reconciling', 'cancel_requested'].includes(task.state);
}
