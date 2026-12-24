import { resolveTraceId } from '../../lib/trace.js';
import type pg from 'pg';
import { transaction } from '../identity/store.js';
import { replaceResourceRefs } from '../storage/references.js';
import { terminal, type TaskRow } from '../tasks/model.js';
import { finalizeUnsuccessfulTaskTx } from '../tasks/reservations.js';
import { abandonRunningAttemptSql } from '../tasks/lifecycle.js';
import { removeHuoxThread } from './agent.js';
import { cleanExpiredAttachmentDrafts, releaseThreadAttachments } from './attachments.js';
import { agentReplyKind } from './model.js';

export async function scheduleChatCleanup(pool: pg.Pool, wake: () => Promise<void>) {
  const due = await pool.query(`SELECT 1 FROM chat_conversation_deletions
    WHERE cleanup_after<=now() OR cleaned_at<now()-interval '7 days'
    UNION ALL SELECT 1 FROM resource_refs WHERE ref_kind='agent_chat_draft'
      AND created_at<now()-interval '24 hours' LIMIT 1`);
  if (due.rowCount) await wake();
}

interface Receipt {
  id:string; user_id:string; session_id:string; auth_method:'bearer'|'cookie';
}
interface TurnTask extends TaskRow { message_id:string; resource_id:string|null }

// Tombstones are the durable work queue. Competing maintenance workers claim a
// bounded batch. A crash at any point leaves an idempotent, retryable receipt.
export async function cleanDeletedChats(pool: pg.Pool, origin: string | undefined) {
  await cleanExpiredAttachmentDrafts(pool);
  await pool.query(`DELETE FROM chat_conversation_deletions WHERE id IN (
    SELECT id FROM chat_conversation_deletions WHERE cleaned_at < now()-interval '7 days' ORDER BY cleaned_at LIMIT 128)`);
  const {rows} = await pool.query<Receipt>(`WITH due AS (
    SELECT id FROM chat_conversation_deletions WHERE cleanup_after<=clock_timestamp()
    ORDER BY cleanup_after,id LIMIT 8 FOR UPDATE SKIP LOCKED)
    UPDATE chat_conversation_deletions c SET cleanup_after=clock_timestamp()+interval '1 minute'
    FROM due WHERE c.id=due.id RETURNING c.id,c.user_id,c.session_id,c.auth_method`);
  for (const receipt of rows) {
    try {
      const {id,user_id:userId} = receipt;
      const state = await transaction(pool, async tx => {
        // Task first, as in parser callbacks and reply publication. A live parser
        // must acknowledge its external job before its callback inbox is removed.
        const {rows:turns} = await tx.query<TurnTask>(`SELECT t.*,m.message_id,m.resource_id
          FROM chat_turns m JOIN tasks t ON t.id=m.run_id AND t.user_id=m.user_id
          WHERE m.conversation_id=$1 AND m.user_id=$2 ORDER BY m.turn_no LIMIT 64 FOR UPDATE OF t`,[id,userId]);
        for (const turn of turns) {
          if (!terminal(turn.state)) {
            const ref = turn.external_reference ?? '';
            // A claimed native turn may still be streaming on an Agent Pod.
            // Keep its record until the generation worker settles it.
            if(turn.kind===agentReplyKind && turn.external_state==='submitted') {
              await tx.query('UPDATE tasks SET cancel_requested_at=coalesce(cancel_requested_at,now()) WHERE id=$1',[turn.id]);
              continue;
            }
            if (/^xberg-(bound|intent|job|cancelling):/u.test(ref)) {
              await tx.query('UPDATE tasks SET cancel_requested_at=coalesce(cancel_requested_at,now()) WHERE id=$1',[turn.id]);
              continue;
            }
            if (turn.external_state === 'none') {
              if (turn.state === 'running'||turn.state==='cancel_requested')
                await tx.query(abandonRunningAttemptSql,[turn.id,turn.attempt_no]);
              await finalizeUnsuccessfulTaskTx(tx,turn,{state:'cancelled',errorCode:'CHAT_CONVERSATION_DELETED'});
            } else if (!ref.startsWith('huox:') && turn.state === 'running') continue;
          }
          await tx.query("UPDATE task_outbox SET status='superseded' WHERE task_id=$1 AND status IN ('pending','delivering')",[turn.id]);
          // Only turns stored by Server can own a direct Resource reference, parser inbox or reply chunks.
          if (turn.kind !== agentReplyKind) {
            if (turn.resource_id) await replaceResourceRefs(tx,userId,'chat_message',turn.message_id,[]);
            await tx.query('DELETE FROM document_parse_callbacks WHERE task_id=$1',[turn.id]);
            await tx.query('DELETE FROM chat_reply_chunks WHERE run_id=$1',[turn.id]);
          }
          await tx.query('DELETE FROM chat_turns WHERE run_id=$1 AND conversation_id=$2',[turn.id,id]);
        }
        return (await tx.query(`SELECT agent_inflight,agent_contacted,
          EXISTS (SELECT 1 FROM chat_turns WHERE conversation_id=$1) AS has_turns
          FROM chat_conversations WHERE id=$1 AND deleted_at IS NOT NULL`,[id])).rows[0];
      });
      if (state?.has_turns) continue;
      if (state?.agent_inflight) {
        await pool.query("UPDATE chat_conversation_deletions SET cleanup_error='CHAT_AGENT_SETTLEMENT_PENDING' WHERE id=$1 AND cleaned_at IS NULL",[id]);
        continue;
      }
      if (!state || state.agent_contacted) {
        if (!origin) throw new Error('CHAT_AGENT_UNAVAILABLE');
        await removeHuoxThread(origin,{userId,traceId:resolveTraceId(),sessionId:receipt.session_id,authMethod:receipt.auth_method},id);
      }
      await transaction(pool, async tx => {
        await releaseThreadAttachments(tx, userId, id);
        const removed = await tx.query('DELETE FROM chat_conversations WHERE id=$1 AND user_id=$2 AND deleted_at IS NOT NULL AND agent_inflight IS NULL', [id,userId]);
        if (!state || removed.rowCount) await tx.query(`UPDATE chat_conversation_deletions SET cleaned_at=now(),cleanup_after=NULL,cleanup_error=NULL,
          session_id=NULL,auth_method=NULL WHERE id=$1`,[id]);
      });
    } catch {
      await pool.query("UPDATE chat_conversation_deletions SET cleanup_error='CHAT_CLEANUP_RETRY' WHERE id=$1 AND cleaned_at IS NULL",[receipt.id]);
    }
  }
}
