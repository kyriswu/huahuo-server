import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { FastifyBaseLogger } from 'fastify';
import type { ManticoreChatMessages } from '../../integrations/search-index/chat-messages.js';
import { idempotent } from '../../lib/idempotency.js';
import { activeSessionSql, assertScope, DomainError, lock, transaction, type Scope } from '../identity/store.js';
import type { ResourceClaims } from '../storage/resource-claims.js';
import { agentReplyKind, maxChatSummaryChars, type ChatSearchMessage } from './model.js';
import { ownsHuoxThread } from './agent.js';

export class ChatService {
  constructor(private readonly pool: pg.Pool, private readonly secret: string,
    private readonly claims: ResourceClaims, private readonly agentOrigin?: string,
    private readonly index?: ManticoreChatMessages, private readonly logger?: Pick<FastifyBaseLogger, 'warn'>) {}

  private authorized<T>(scope: Scope, action: (tx: pg.PoolClient) => Promise<T>, threadId?:string) {
    return transaction(this.pool, async tx => {
      await assertScope(tx, scope, threadId);
      return action(tx);
    });
  }

  private async visible(tx: pg.PoolClient, scope: Scope, id: string) {
    const { rowCount } = await tx.query(
      'SELECT 1 FROM chat_conversations WHERE id=$1 AND user_id=$2 AND deleted_at IS NULL FOR UPDATE',
      [id, scope.userId]);
    if (!rowCount) throw new DomainError(404, 'CHAT_CONVERSATION_NOT_FOUND');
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
  async recordHuoxMessage(scope: Scope, input: { conversationId: string; title: string; messageAt: string;
    summary?: string | null; searchMessages?: ChatSearchMessage[] }) {
    const { conversationId, messageAt } = input;
    const title = input.title.trim() || '新聊天';
    const summary = input.summary?.trim() || null;
    if ([...title].length > 48 || title.includes('\0') || !Number.isFinite(Date.parse(messageAt)) ||
        (summary && ([...summary].length > maxChatSummaryChars || summary.includes('\0')))) {
      throw new DomainError(400, 'CHAT_CONVERSATION_RECORD_INVALID');
    }
    const receipt = await transaction(this.pool, async tx => {
      if (!scope.chatExecution) await assertScope(tx, scope);
      await this.lockConversation(tx, conversationId);
      if (scope.chatExecution) await assertScope(tx, scope, conversationId, true);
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
    // The index is best effort. Release the connection and acknowledge the receipt immediately.
    if (this.index && input.searchMessages?.length) {
      void this.index.replace(scope.userId, conversationId.toLowerCase(), input.searchMessages).catch(() => {
        this.logger?.warn({event:'chat.search_index.failed', traceId:scope.traceId, conversationId}, 'Chat index write failed');
      });
    }
    return receipt;
  }

  async search(scope: Scope, keyword: string, limit: number, cursor?: string) {
    if (!this.index) throw new DomainError(503, 'CHAT_SEARCH_UNAVAILABLE');
    // Never hold a PostgreSQL transaction open while waiting for Manticore.
    const page = await this.index.search(scope.userId, keyword, limit, cursor);
    return this.authorized(scope, async tx => {
      if (!page.items.length) return page;
      const ids = [...new Set(page.items.map(item => item.conversationId))];
      const { rows } = await tx.query<{id:string; title:string}>(
        'SELECT id,title FROM chat_conversations WHERE user_id=$1 AND deleted_at IS NULL AND id=ANY($2::uuid[])',
        [scope.userId, ids]);
      const titles = new Map(rows.map(row => [row.id, row.title]));
      const items = page.items.flatMap(item => {
        const conversationTitle = titles.get(item.conversationId);
        return conversationTitle === undefined ? [] : [{...item, conversationTitle}];
      });
      return {...page, items};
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

  async conversations(scope: Scope, cursor: string | undefined, limit: number) {
    // Preserve PostgreSQL's microsecond timestamp in the cursor.
    const page = cursor?.split('|');
    if (page && (page.length !== 2 || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/u.test(page[0]!) ||
      !Number.isFinite(Date.parse(page[0]!)) || new Date(page[0]!).toISOString().slice(0,19) !== page[0]!.slice(0,19) || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/u.test(page[1]!))) {
      await assertScope(this.pool, scope);
      throw new DomainError(400, 'CHAT_CURSOR_INVALID');
    }
    // A missing session yields no rows. A valid session with an empty page yields one null row.
    const { rows } = await this.pool.query<{
      conversationId: string; title: string; summary: string | null; lastMessageAt: string; pendingRunId: string | null;
    } | { conversationId: null }>(`SELECT history.*
      FROM (${activeSessionSql}) session
      LEFT JOIN LATERAL (
        SELECT id AS "conversationId",title,summary,
        to_char(updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "lastMessageAt",
        (SELECT m.run_id FROM chat_turns m JOIN tasks t ON t.id=m.run_id AND t.user_id=m.user_id
          WHERE m.conversation_id=c.id AND m.user_id=c.user_id AND t.kind=$6
            AND t.state NOT IN ('succeeded','failed','cancelled') ORDER BY m.turn_no DESC LIMIT 1) AS "pendingRunId"
        FROM chat_conversations c WHERE user_id=$2 AND deleted_at IS NULL
          AND ($3::timestamptz IS NULL OR (updated_at,id)<($3,$4::uuid))
        ORDER BY updated_at DESC,id DESC LIMIT $5
      ) history ON true
      ORDER BY history."lastMessageAt" DESC,history."conversationId" DESC`,
      [scope.sessionId, scope.userId, page?.[0], page?.[1], limit + 1, agentReplyKind]);
    if (!rows.length) throw new DomainError(401, 'AUTH_SESSION_EXPIRED');
    const items = rows.slice(0, limit).flatMap(row => {
      if (row.conversationId === null) return [];
      const {pendingRunId,...item} = row;
      return [{...item,...(pendingRunId && {pendingRunId})}];
    });
    const last = items.at(-1);
    return { items, nextCursor: rows.length > limit && last ? last.lastMessageAt + '|' + last.conversationId : null };
  }
}
