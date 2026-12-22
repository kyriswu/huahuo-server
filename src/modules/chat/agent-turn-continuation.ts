import type pg from 'pg';
import { enqueueIntent, type TaskRow } from '../tasks/model.js';
import { agentReplyKind, chatKind } from './model.js';

const dependenciesSettled = `NOT EXISTS (
  SELECT 1 FROM unnest(m.attachment_task_ids) AS dependency(id)
  JOIN tasks child ON child.id=dependency.id AND child.user_id=m.user_id
  WHERE child.state NOT IN ('succeeded','failed','cancelled')
)`;

// The existing scheduler repairs missed wakeups, including concurrent child
// completions or a parser finishing during admission of the message.
export const chatAgentContinuationSql = `(
  (t.kind IN ('${agentReplyKind}','${chatKind}') AND t.external_state='none' AND t.state='waiting_external' AND EXISTS (
    SELECT 1 FROM chat_turns m WHERE m.run_id=t.id AND m.user_id=t.user_id AND ${dependenciesSettled}
  )) OR (t.kind='${agentReplyKind}' AND t.external_state='submitted')
)`;

export const resumesAgentReply = (task: TaskRow) =>
  task.kind===agentReplyKind && task.external_state==='submitted';

/** The child terminal write and the parent outbox receipt share the transaction. */
export async function wakeAgentRepliesTx(tx: pg.PoolClient, child: TaskRow) {
  const {rows}=await tx.query<{id:string}>(`SELECT t.id FROM chat_turns m
    JOIN tasks t ON t.id=m.run_id AND t.user_id=m.user_id
    WHERE m.user_id=$1 AND cardinality(m.attachment_task_ids)>0 AND m.attachment_task_ids @> ARRAY[$2::uuid]
      AND t.kind=ANY($3::text[]) AND t.state='waiting_external' AND t.external_state='none' AND ${dependenciesSettled}
    ORDER BY t.id FOR UPDATE OF t SKIP LOCKED`,[child.user_id,child.id,[agentReplyKind,chatKind]]);
  await enqueueIntent(tx,rows.map(row=>row.id));
}
