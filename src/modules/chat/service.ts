import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { AppConfig } from '../../config/config.js';
import { idempotent } from '../../lib/idempotency.js';
import { resolveTraceId } from '../../lib/trace.js';
import { maxInterpretationImageBytes } from '../image-interpretations/service.js';
import { assertScope, DomainError, lock, transaction, type Scope } from '../identity/store.js';
import type { ResourceClaims } from '../storage/resource-claims.js';
import { attachResource } from '../storage/references.js';
import { isReadyFileDocument, prepareResourceDocument } from '../file-documents/repository.js';
import { enqueueIntent, event, terminal } from '../tasks/model.js';
import { agentReplyKind, chatKind, maxChatPdfBytes, maxMaterialChars, type ChatInput } from './model.js';
import { ownsHuoxThread } from './agent.js';

// Keep the phase on failed/reconciling runs so App can distinguish extraction from generation.
const phaseSql = `CASE WHEN t.state='succeeded' THEN 'completed'
  WHEN m.input_type='text' OR t.external_reference LIKE 'huox:%' THEN 'generating'
  ELSE 'preparing' END AS phase`;

export class ChatService {
  constructor(private readonly pool: pg.Pool, private readonly secret: string,
    private readonly claims: ResourceClaims, private readonly config: AppConfig) {}

  private authorized<T>(scope: Scope, action: (tx: pg.PoolClient) => Promise<T>, threadId?:string) {
    return transaction(this.pool, async tx => {
      await assertScope(tx, scope, threadId);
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
    if (!this.config.agentBaseUrl) throw new DomainError(404, 'CHAT_CONVERSATION_NOT_FOUND');
    const owned = await ownsHuoxThread(this.config.agentBaseUrl, scope, id).catch(() => {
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
  recordHuoxMessage(scope: Scope, input: { conversationId: string; title: string; messageAt: string }) {
    const { conversationId, messageAt } = input;
    const title = input.title.trim() || '新聊天';
    if ([...title].length > 48 || title.includes('\0') || !Number.isFinite(Date.parse(messageAt))) {
      throw new DomainError(400, 'CHAT_CONVERSATION_RECORD_INVALID');
    }
    return transaction(this.pool, async tx => {
      if (!scope.chatExecution) await assertScope(tx, scope);
      await this.lockConversation(tx, conversationId);
      if (scope.chatExecution) await assertScope(tx, scope, conversationId, true);
      if ((await tx.query('SELECT 1 FROM chat_conversation_deletions WHERE id=$1', [conversationId])).rowCount) {
        throw new DomainError(404, 'CHAT_CONVERSATION_NOT_FOUND');
      }
      const recorded = await tx.query(`INSERT INTO chat_conversations(id,user_id,title,updated_at,agent_contacted)
        VALUES($1,$2,$3,$4,true) ON CONFLICT(id) DO UPDATE
        SET updated_at=greatest(chat_conversations.updated_at,excluded.updated_at),agent_contacted=true
        WHERE chat_conversations.user_id=excluded.user_id AND chat_conversations.deleted_at IS NULL
        RETURNING id`, [conversationId, scope.userId, title, messageAt]);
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
      const { rows } = await tx.query<{conversationId:string;title:string;lastMessageAt:string;pendingRunId:string|null}>(`SELECT id AS "conversationId",title,
        to_char(updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "lastMessageAt",
        (SELECT m.run_id FROM chat_turns m JOIN tasks t ON t.id=m.run_id AND t.user_id=m.user_id
          WHERE m.conversation_id=c.id AND m.user_id=c.user_id AND t.kind=$5
            AND t.state NOT IN ('succeeded','failed','cancelled') ORDER BY m.turn_no DESC LIMIT 1) AS "pendingRunId"
        FROM chat_conversations c WHERE user_id=$1 AND deleted_at IS NULL AND ($2::timestamptz IS NULL OR (updated_at,id)<($2,$3::uuid))
        ORDER BY updated_at DESC,id DESC LIMIT $4`, [scope.userId, page?.[0], page?.[1], limit + 1,agentReplyKind]);
      const items = rows.slice(0, limit).map(({pendingRunId,...item})=>({...item,...(pendingRunId && {pendingRunId})})),
        last = items.at(-1);
      return { items, nextCursor: rows.length > limit && last ? last.lastMessageAt + '|' + last.conversationId : null };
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
        const dependencies: string[] = [];
        if (input.type !== 'text') {
          await this.claims.ensure(tx, scope, undefined, [input.resourceId],undefined,undefined,'chat');
          const { rows: [r] } = await tx.query('SELECT file_name,mime_type,size_bytes,object_version FROM resources WHERE resource_id=$1 AND user_id=$2',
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
          if (input.type==='file') {
            const document = await prepareResourceDocument(tx,scope,{
              resourceId:input.resourceId,objectVersion:r.object_version,fileName:r.file_name,
              mimeType:r.mime_type,sizeBytes:Number(r.size_bytes),
            },this.config,true);
            if (!isReadyFileDocument(document) && document.task_id) dependencies.push(document.task_id);
          }
        }
        const text = input.type === 'text' ? input.text.trim() : null;
        await tx.query(`INSERT INTO chat_turns(run_id,conversation_id,user_id,message_id,assistant_id,turn_no,
          session_id,auth_method,input_type,input_text,resource_id,file_name,attachment_task_ids)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`, [
          runId, conversationId, scope.userId, messageId, randomUUID(), conversation.next_turn, scope.sessionId,
          scope.authMethod ?? 'bearer', input.type, text, input.type === 'text' ? null : input.resourceId, fileName, dependencies,
        ]);
        await tx.query(`UPDATE chat_conversations SET next_turn=next_turn+1,updated_at=clock_timestamp(),
          title=CASE WHEN next_turn=1 AND NOT title_edited THEN left($2,48) ELSE title END WHERE id=$1`, [conversationId, text ?? fileName]);
        await tx.query(`INSERT INTO tasks(id,user_id,kind,queue,state,trace_id,max_attempts)
          VALUES ($1,$2,$3,'generation',$4,$5,2)`, [runId,scope.userId,chatKind,dependencies.length?'waiting_external':'queued',resolveTraceId(scope.traceId)]);
        if (!dependencies.length) await enqueueIntent(tx, runId);
        await event(tx, runId);
        return { conversationId, runId, messageId };
      });
    });
  }

  messages(scope: Scope, id: string, before: number | undefined, limit: number) {
    return this.authorized(scope, async tx => {
      if (!(await tx.query('SELECT 1 FROM chat_conversations WHERE id=$1 AND user_id=$2 AND deleted_at IS NULL FOR SHARE', [id, scope.userId])).rowCount)
        throw new DomainError(404, 'CHAT_CONVERSATION_NOT_FOUND');
      const { rows } = await tx.query(`SELECT m.run_id,m.turn_no,m.message_id,m.assistant_id,m.input_type,m.input_text,m.resource_id,m.file_name,m.answer,t.state,t.error_code,${phaseSql} FROM chat_turns m JOIN tasks t ON t.id=m.run_id
        WHERE conversation_id=$1 AND m.user_id=$2 AND m.agent_request IS NULL AND ($3::int IS NULL OR turn_no<$3)
        ORDER BY turn_no DESC LIMIT $4`, [id, scope.userId, before, limit + 1]);
      const turns = rows.slice(0, limit).reverse();
      return { nextCursor: rows.length > limit ? turns[0]!.turn_no : null, items: turns.flatMap(row => {
        const common = { runId: row.run_id, state: row.state, phase: row.phase, errorCode: row.error_code };
        const input = row.input_type === 'text' ? { type: 'text', text: row.input_text }
          : { type: row.input_type, resourceId: row.resource_id, fileName: row.file_name };
        return [{ ...common, messageId: row.message_id, role: 'user', input },
          ...(row.answer === null ? [] : [{ ...common, messageId: row.assistant_id, role: 'assistant', text: row.answer }])];
      }) };
    });
  }

  run(scope: Scope, id: string) {
    return this.authorized(scope, async tx => {
      const { rows: [row] } = await tx.query(`SELECT m.run_id AS "runId",conversation_id AS "conversationId",
        message_id AS "messageId",assistant_id AS "assistantMessageId",answer,t.state,${phaseSql},t.error_code AS "errorCode"
        FROM chat_turns m JOIN tasks t ON t.id=m.run_id JOIN chat_conversations c ON c.id=m.conversation_id WHERE c.deleted_at IS NULL AND m.run_id=$1 AND m.user_id=$2 AND m.agent_request IS NULL`, [id, scope.userId]);
      if (!row) throw new DomainError(404, 'CHAT_RUN_NOT_FOUND');
      return row;
    });
  }

  async chunks(scope: Scope, id: string, after: number) {
    return this.authorized(scope, async tx => (await tx.query<{sequence:number;text:string}>(`SELECT sequence,text
      FROM chat_reply_chunks c JOIN chat_turns m USING(run_id) JOIN chat_conversations v ON v.id=m.conversation_id WHERE v.deleted_at IS NULL AND run_id=$1 AND m.user_id=$2
      AND sequence>$3 ORDER BY sequence LIMIT 128`, [id, scope.userId, after])).rows);
  }
}
