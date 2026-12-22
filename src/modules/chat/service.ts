import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { idempotent } from '../../lib/idempotency.js';
import { resolveTraceId } from '../../lib/trace.js';
import { maxInterpretationImageBytes } from '../image-interpretations/service.js';
import { assertScope, DomainError, lock, transaction, type Scope } from '../identity/store.js';
import type { ResourceClaims } from '../storage/resource-claims.js';
import { attachResource } from '../storage/references.js';
import { enqueueIntent, event, terminal } from '../tasks/model.js';
import type { ExecutionStep } from './execution.js';
import { chatKind, maxChatPdfBytes, maxChatSummaryChars, maxMaterialChars, type ChatInput } from './model.js';
import { ownsHuoxThread } from './agent.js';

// Keep the phase on failed/reconciling runs so App can distinguish extraction from generation.
// A known PDF receipt may be re-claimed after a callback or an expired lease.
const stateSql = `CASE WHEN t.state='reconciling' AND (t.external_reference LIKE 'xberg-bound:%'
  OR t.external_reference LIKE 'xberg-job:%' OR t.external_reference LIKE 'xberg-cancelling:%')
  THEN 'waiting_external' ELSE t.state END AS state`;
const phaseSql = `CASE WHEN t.state='succeeded' THEN 'completed'
  WHEN m.input_type='text' OR t.external_reference LIKE 'huox:%' THEN 'generating'
  ELSE 'preparing' END AS phase`;

// Both queries bind the authenticated user at $2. Recheck ownership and active state
// on each read so replay cannot disclose an unavailable asset or a stale title.
const publicStepSql = `CASE WHEN step ? 'sourceAssetIds' THEN (step - 'sourceAssetIds') ||
  jsonb_build_object('sources', (SELECT coalesce(jsonb_agg(jsonb_build_object(
    'contentAssetId', a.content_asset_id, 'title', a.title) ORDER BY ids.ordinality),'[]'::jsonb)
    FROM jsonb_array_elements_text(step->'sourceAssetIds') WITH ORDINALITY AS ids(id,ordinality)
    JOIN content_assets a ON a.content_asset_id=ids.id::uuid AND a.user_id=$2 AND a.state='active'))
  ELSE step END`;

export class ChatService {
  constructor(private readonly pool: pg.Pool, private readonly secret: string,
    private readonly claims: ResourceClaims, private readonly agentOrigin?: string) {}

  private authorized<T>(scope: Scope, action: (tx: pg.PoolClient) => Promise<T>) {
    return transaction(this.pool, async tx => {
      await assertScope(tx, scope);
      return action(tx);
    });
  }

  private async visible(tx: pg.PoolClient, scope: Scope, id: string) {
    const { rows: [row] } = await tx.query<{next_turn:number}>(
      'SELECT next_turn FROM chat_conversations WHERE id=$1 AND user_id=$2 AND deleted_at IS NULL FOR UPDATE',
      [id, scope.userId]);
    if (!row) throw new DomainError(404, 'CHAT_CONVERSATION_NOT_FOUND');
    return row;
  }

  rename(scope: Scope, id: string, raw: string) {
    const title = raw.trim();
    if (!title || [...title].length > 48 || title.includes('\0')) throw new DomainError(400, 'CHAT_TITLE_INVALID');
    return this.authorized(scope, async tx => {
      await this.visible(tx, scope, id);
      await tx.query('UPDATE chat_conversations SET title=$2,title_edited=true WHERE id=$1', [id, title]);
      return {conversationId:id, title};
    });
  }

  private lockConversation(tx: pg.PoolClient, id: string) {
    return lock(tx, 'chat-conversation:' + id.toLowerCase());
  }

  private async markDeleted(tx: pg.PoolClient, scope: Scope, id: string) {
    const { rows: [row] } = await tx.query('SELECT deleted_at FROM chat_conversations WHERE id=$1 AND user_id=$2 FOR UPDATE', [id, scope.userId]);
    if (row && !row.deleted_at) {
      await tx.query("UPDATE chat_conversations SET deleted_at=now(),title='' WHERE id=$1", [id]);
      await tx.query('INSERT INTO chat_conversation_deletions(id,user_id,session_id,auth_method) VALUES($1,$2,$3,$4)',
        [id,scope.userId,scope.sessionId,scope.authMethod ?? 'bearer']);
      return false;
    }
    const {rows:[receipt]} = await tx.query('SELECT cleaned_at FROM chat_conversation_deletions WHERE id=$1 AND user_id=$2',[id,scope.userId]);
    return receipt ? Boolean(receipt.cleaned_at) : undefined;
  }

  async remove(scope: Scope, id: string) {
    const pending = await this.authorized(scope, async tx => {
      await this.lockConversation(tx, id);
      return this.markDeleted(tx, scope, id);
    });
    if (pending !== undefined) return pending;
    if (!this.agentOrigin) throw new DomainError(404, 'CHAT_CONVERSATION_NOT_FOUND');
    const owned = await ownsHuoxThread(this.agentOrigin, scope, id).catch(() => {
      throw new DomainError(503, 'CHAT_AGENT_UNAVAILABLE');
    });
    if (!owned) throw new DomainError(404, 'CHAT_CONVERSATION_NOT_FOUND');
    return this.authorized(scope, async tx => {
      // Registration may have created the row during the remote ownership check.
      await this.lockConversation(tx, id);
      const pending = await this.markDeleted(tx, scope, id);
      if (pending !== undefined) return pending;
      await this.claims.lockAccount(tx, scope);
      await tx.query(`INSERT INTO chat_conversation_deletions(id,user_id,session_id,auth_method)
        VALUES($1,$2,$3,$4) ON CONFLICT(id) DO NOTHING`, [id, scope.userId, scope.sessionId, scope.authMethod ?? 'bearer']);
      const { rows: [receipt] } = await tx.query(`SELECT cleaned_at FROM chat_conversation_deletions
        WHERE id=$1 AND user_id=$2`, [id, scope.userId]);
      if (!receipt) throw new DomainError(404, 'CHAT_CONVERSATION_NOT_FOUND');
      return Boolean(receipt.cleaned_at);
    });
  }

  /** Register a saved user message from a trusted HuoX parent thread. */
  recordHuoxMessage(scope: Scope, input: { conversationId: string; title: string; messageAt: string; summary?: string | null }) {
    const { conversationId, messageAt } = input;
    const title = input.title.trim() || '新聊天';
    const summary = input.summary?.trim() || null;
    if ([...title].length > 48 || title.includes('\0') || !Number.isFinite(Date.parse(messageAt)) ||
        (summary && ([...summary].length > maxChatSummaryChars || summary.includes('\0')))) {
      throw new DomainError(400, 'CHAT_CONVERSATION_RECORD_INVALID');
    }
    return this.authorized(scope, async tx => {
      await this.lockConversation(tx, conversationId);
      if ((await tx.query('SELECT 1 FROM chat_conversation_deletions WHERE id=$1', [conversationId])).rowCount) {
        throw new DomainError(404, 'CHAT_CONVERSATION_NOT_FOUND');
      }
      // Summaries can arrive after a newer message. Order them by the last message they cover.
      const recorded = await tx.query(`INSERT INTO chat_conversations AS c
        (id,user_id,title,updated_at,agent_contacted,summary,summary_message_at)
        VALUES($1,$2,$3,$4,true,$5,CASE WHEN $5::text IS NOT NULL THEN $4::timestamptz END)
        ON CONFLICT(id) DO UPDATE SET
          updated_at=greatest(c.updated_at,excluded.updated_at),agent_contacted=true,
          summary=CASE WHEN excluded.summary IS NOT NULL AND
            (c.summary_message_at IS NULL OR excluded.summary_message_at > c.summary_message_at)
            THEN excluded.summary ELSE c.summary END,
          summary_message_at=greatest(c.summary_message_at,excluded.summary_message_at)
        WHERE c.user_id=excluded.user_id AND c.deleted_at IS NULL
        RETURNING id`, [conversationId, scope.userId, title, messageAt, summary]);
      if (!recorded.rowCount) throw new DomainError(404, 'CHAT_CONVERSATION_NOT_FOUND');
      return { conversationId };
    });
  }

  create(scope: Scope, key: string) {
    return this.authorized(scope, async tx => {
      const result = await idempotent(tx, this.secret, scope.userId, 'chat.create', key, {}, async () => {
        const conversationId = randomUUID();
        await tx.query('INSERT INTO chat_conversations(id,user_id,title) VALUES ($1,$2,$3)', [conversationId, scope.userId, '新聊天']);
        return { conversationId };
      });
      await this.visible(tx, scope, result.conversationId);
      return result;
    });
  }

  conversations(scope: Scope, cursor: string | undefined, limit: number) {
    return this.authorized(scope, async tx => {
      // Preserve PostgreSQL's microsecond timestamp in the cursor.
      const page = cursor?.split('|');
      if (page && (page.length !== 2 || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/u.test(page[0]!) ||
        !Number.isFinite(Date.parse(page[0]!)) || new Date(page[0]!).toISOString().slice(0,19) !== page[0]!.slice(0,19) || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/u.test(page[1]!)))
        throw new DomainError(400, 'CHAT_CURSOR_INVALID');
      const { rows } = await tx.query(`SELECT id AS "conversationId",title,summary,
        to_char(updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "lastMessageAt"
        FROM chat_conversations WHERE user_id=$1 AND deleted_at IS NULL AND ($2::timestamptz IS NULL OR (updated_at,id)<($2,$3::uuid))
        ORDER BY updated_at DESC,id DESC LIMIT $4`, [scope.userId, page?.[0], page?.[1], limit + 1]);
      const items = rows.slice(0, limit), last = items.at(-1);
      return { items, nextCursor: rows.length > limit ? last.lastMessageAt + '|' + last.conversationId : null };
    });
  }

  send(scope: Scope, conversationId: string, input: ChatInput, key: string) {
    return this.authorized(scope, async tx => {
      const conversation = await this.visible(tx, scope, conversationId);
      return idempotent(tx, this.secret, scope.userId, 'chat.send', key, { conversationId, input }, async () => {
        const { rows: [last] } = await tx.query(`SELECT t.state FROM chat_turns m JOIN tasks t ON t.id=m.run_id
          WHERE conversation_id=$1 ORDER BY turn_no DESC LIMIT 1`, [conversationId]);
        if (last && !terminal(last.state)) throw new DomainError(409, 'CHAT_REPLY_IN_PROGRESS');
        const runId = randomUUID(), messageId = randomUUID();
        let fileName: string | null = null;
        if (input.type !== 'text') {
          await this.claims.ensure(tx, scope, undefined, [input.resourceId],undefined,undefined,'chat');
          const { rows: [r] } = await tx.query('SELECT file_name,mime_type,size_bytes FROM resources WHERE resource_id=$1 AND user_id=$2',
            [input.resourceId, scope.userId]);
          if (input.type === 'image') {
            if (!/^image\/(?:jpeg|png|webp|gif)$/u.test(r.mime_type)) throw new DomainError(400, 'CHAT_IMAGE_FORMAT_UNSUPPORTED');
            if (Number(r.size_bytes) > maxInterpretationImageBytes) throw new DomainError(413, 'CHAT_IMAGE_TOO_LARGE');
          } else if (r.mime_type !== 'application/pdf' && r.mime_type !== 'text/plain') {
            throw new DomainError(400, 'CHAT_FILE_FORMAT_UNSUPPORTED');
          }
          if (input.type === 'file' && Number(r.size_bytes) > (r.mime_type === 'application/pdf' ? maxChatPdfBytes : maxMaterialChars * 4))
            throw new DomainError(413, 'CHAT_FILE_TOO_LARGE');
          fileName = r.file_name;
          await attachResource(tx, scope.userId, input.resourceId, 'chat_message', messageId);
        }
        const text = input.text?.trim() ?? null;
        await tx.query(`INSERT INTO chat_turns(run_id,conversation_id,user_id,message_id,assistant_id,turn_no,
          session_id,auth_method,input_type,input_text,resource_id,file_name)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`, [
          runId, conversationId, scope.userId, messageId, randomUUID(), conversation.next_turn, scope.sessionId,
          scope.authMethod ?? 'bearer', input.type, text, input.type === 'text' ? null : input.resourceId, fileName,
        ]);
        await tx.query(`UPDATE chat_conversations SET next_turn=next_turn+1,updated_at=clock_timestamp(),
          title=CASE WHEN next_turn=1 AND NOT title_edited THEN left($2,48) ELSE title END WHERE id=$1`, [conversationId, text ?? fileName]);
        await tx.query(`INSERT INTO tasks(id,user_id,kind,queue,state,trace_id,max_attempts)
          VALUES ($1,$2,$3,'generation','queued',$4,2)`, [runId, scope.userId, chatKind, resolveTraceId(scope.traceId)]);
        await enqueueIntent(tx, runId);
        await event(tx, runId);
        return { conversationId, runId, messageId };
      });
    });
  }

  messages(scope: Scope, id: string, before: number | undefined, limit: number) {
    return this.authorized(scope, async tx => {
      if (!(await tx.query('SELECT 1 FROM chat_conversations WHERE id=$1 AND user_id=$2 AND deleted_at IS NULL FOR SHARE', [id, scope.userId])).rowCount)
        throw new DomainError(404, 'CHAT_CONVERSATION_NOT_FOUND');
      const { rows } = await tx.query(`WITH page AS (SELECT m.run_id,m.created_at,m.turn_no,m.message_id,m.assistant_id,m.input_type,m.input_text,m.resource_id,m.file_name,m.answer,${stateSql},t.error_code,${phaseSql} FROM chat_turns m JOIN tasks t ON t.id=m.run_id
        WHERE conversation_id=$1 AND m.user_id=$2 AND ($3::int IS NULL OR turn_no<$3)
        ORDER BY turn_no DESC LIMIT $4)
        SELECT page.*,coalesce(page.answer, (SELECT string_agg(text,'' ORDER BY sequence)
          FROM chat_reply_chunks WHERE run_id=page.run_id AND step IS NULL)) AS visible_text,
          ARRAY(SELECT ${publicStepSql} FROM (
            SELECT DISTINCT ON (step->>'stepId') step,
              min(sequence) OVER (PARTITION BY step->>'stepId') AS first_sequence
            FROM chat_reply_chunks WHERE run_id=page.run_id AND step IS NOT NULL
            ORDER BY step->>'stepId',sequence DESC
          ) latest ORDER BY first_sequence) AS steps
        FROM page ORDER BY turn_no DESC`, [id, scope.userId, before, limit + 1]);
      const turns = rows.slice(0, limit).reverse();
      return { nextCursor: rows.length > limit ? turns[0]!.turn_no : null, items: turns.flatMap(row => {
        const common = { runId: row.run_id, startedAt: row.created_at.toISOString(), state: row.state, phase: row.phase, errorCode: row.error_code };
        const input = row.input_type === 'text' ? { type: 'text', text: row.input_text }
          : { type: row.input_type, resourceId: row.resource_id, fileName: row.file_name,
              ...(row.input_text !== null && { text: row.input_text }) };
        return [{ ...common, messageId: row.message_id, role: 'user', input },
          ...(row.visible_text === null && !row.steps.length ? [] : [{ ...common, messageId: row.assistant_id, role: 'assistant',
            ...(row.visible_text !== null && { text: row.visible_text }), steps: row.steps }])];
      }) };
    });
  }

  run(scope: Scope, id: string) {
    return this.authorized(scope, async tx => {
      const { rows: [row] } = await tx.query(`SELECT m.run_id AS "runId",conversation_id AS "conversationId",
        message_id AS "messageId",assistant_id AS "assistantMessageId",answer,m.created_at AS "startedAt",${stateSql},${phaseSql},t.error_code AS "errorCode",
        (SELECT coalesce(max(sequence),0)+1 FROM chat_reply_chunks c WHERE c.run_id=m.run_id) AS "nextEventId"
        FROM chat_turns m JOIN tasks t ON t.id=m.run_id JOIN chat_conversations v ON v.id=m.conversation_id WHERE v.deleted_at IS NULL AND m.run_id=$1 AND m.user_id=$2`, [id, scope.userId]);
      if (!row) throw new DomainError(404, 'CHAT_RUN_NOT_FOUND');
      return row;
    });
  }

  async chunks(scope: Scope, id: string, after: number) {
    return this.authorized(scope, async tx => (await tx.query<{sequence:number;text:string;step:ExecutionStep|null}>(`SELECT sequence,text,${publicStepSql} AS step
      FROM chat_reply_chunks c JOIN chat_turns m USING(run_id) JOIN chat_conversations v ON v.id=m.conversation_id WHERE v.deleted_at IS NULL AND run_id=$1 AND m.user_id=$2
      AND sequence>$3 ORDER BY sequence LIMIT 128`, [id, scope.userId, after])).rows);
  }
}
