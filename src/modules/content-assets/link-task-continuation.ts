import type pg from 'pg';
import { enqueueIntent, event, funAsrTaskKind, linkExtractionKind, type TaskRow } from '../tasks/model.js';

// Link imports admit media in source order and park on their last admitted child.
export const linkChildSettledSql = `t.kind='${linkExtractionKind}' AND t.state='waiting_external' AND (
 SELECT child.state FROM link_media_parts part JOIN tasks child ON child.id=part.asr_task_id
 WHERE part.link_task_id=t.id AND part.asr_task_id IS NOT NULL ORDER BY part.node_index DESC LIMIT 1
) IN ('succeeded','failed','cancelled')`;

export const resumesLinkImport = (task: TaskRow) => task.kind === linkExtractionKind && task.state === 'waiting_external';

export async function cancelLinkTranscriptionChildrenTx(tx:pg.PoolClient,task:TaskRow) {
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
