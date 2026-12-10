import type pg from 'pg';
import { releaseCreditReservationTx } from '../billing/reservations.js';
import { enqueueIntent, event, funAsrTaskKind, linkExtractionKind, videoPreparationKind, type TaskRow } from './model.js';
import { finalizeTaskTx, type TerminalOutcome } from './lifecycle.js';
import { enrollmentKind } from '../voiceprints/model.js';
import { failVideoPreparationTx } from './video-preparation-state.js';

/** Existing reservation cleanup adapter; task lifecycle itself has no charging rules. */
export async function finalizeUnsuccessfulTaskTx(
  tx: pg.PoolClient, task: TaskRow, outcome: Exclude<TerminalOutcome, { state: 'succeeded' }>,
) {
  const enrollment = task.kind === enrollmentKind;
  const terminal = enrollment && outcome.state === 'failed' ? { ...outcome, retryable: false } : outcome;
  await finalizeTaskTx(tx, task, terminal, async () => {
    if (task.kind === videoPreparationKind) await failVideoPreparationTx(tx,task);
    if (task.kind === linkExtractionKind) {
      // Remote ASR may already have accepted the upload. Its own state machine reconciles
      // cancellation and releases the reservation; temporary WAVs survive until it settles.
      const children = await tx.query<{id:string; deliver:boolean}>(`UPDATE tasks c SET state='cancel_requested',
          cancel_requested_at=now(),version=c.version+1,available_at=now(),retryable=false
        FROM link_media_parts p WHERE p.link_task_id=$1 AND p.asr_task_id=c.id AND c.user_id=$2 AND c.kind=$3
          AND c.state NOT IN ('succeeded','failed','cancelled') AND c.cancel_requested_at IS NULL
        RETURNING c.id,c.lease_until IS NULL OR c.lease_until<clock_timestamp() AS deliver`,
      [task.id,task.user_id,funAsrTaskKind]);
      for (const child of children.rows) {
        if (child.deliver) await enqueueIntent(tx,child.id);
        await event(tx,child.id);
      }
    }
    if (task.reservation_id) await releaseCreditReservationTx(tx, task.reservation_id,
      { userId: task.user_id, taskId: task.id });
  });
}
