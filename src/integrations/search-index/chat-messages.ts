import { createHash, randomUUID } from 'node:crypto';
import type { AppConfig } from '../../config/config.js';
import { DomainError } from '../../lib/domain-error.js';
import type { ChatSearchMessage } from '../../modules/chat/model.js';
import { ManticoreClient } from './manticore.js';

const table = 'huahuo_chat_messages_v1';
const unavailable = () => new DomainError(503, 'CHAT_SEARCH_UNAVAILABLE');
const maxId = (1n << 63n) - 1n;

// Node 26 supports raw JSON integers. Keep all 63 bits through the HTTP transport.
const json = JSON as JSON & { rawJSON(value: string): object };
function documentId(userId: string, conversationId: string, messageId: string) {
  const digest = createHash('sha256').update(JSON.stringify([userId, conversationId, messageId])).digest();
  return ((digest.readBigUInt64BE() & maxId) || 1n).toString();
}

function snippet(value: string, marker: string) {
  const highlights: {start: number; end: number}[] = [];
  let text = '';
  for (const [index, part] of value.split(marker).entries()) {
    const start = text.length;
    text += part;
    if (index % 2 && part) highlights.push({start, end:text.length});
  }
  return {snippet: text, highlights};
}

type Hit = {
  _source: { user_id: string; conversation_id: string; message_id: string; role: number; created_at: number };
  highlight: { body: string[] };
};

export class ManticoreChatMessages {
  private readonly client: ManticoreClient;
  private pending = 0;

  constructor(config: NonNullable<AppConfig['manticore']>) {
    this.client = new ManticoreClient(config, 'CHAT_MESSAGE');
  }

  async replace(userId: string, conversationId: string, messages: ChatSearchMessage[]) {
    if (this.pending >= 16) throw unavailable();
    this.pending++;
    try {
      const lines = messages.map(message => ({replace: {
        table, id: json.rawJSON(documentId(userId, conversationId, message.messageId)),
        doc: {
          user_id: userId, conversation_id: conversationId, message_id: message.messageId,
          role: message.role === 'user' ? 1 : 2, created_at: Date.parse(message.createdAt), body: message.text,
        },
      }}));
      await this.client.write(table, lines, lines.length, AbortSignal.timeout(2000));
    } finally {
      this.pending--;
    }
  }

  async search(userId: string, keyword: string, limit: number, cursor?: string) {
    const must: object[] = [{equals:{user_id:userId}}, {match_phrase:{body:keyword}}];
    if (cursor) {
      const [time, id] = cursor.split('|');
      if (!time || !id || !/^\d{1,15}\|[1-9]\d{0,18}$/u.test(cursor) || BigInt(id) > maxId)
        throw new DomainError(400, 'CHAT_SEARCH_CURSOR_INVALID');
      // Descending (created_at, id), including other messages in the same millisecond.
      const sameTime = {equals:{created_at:Number(time)}};
      const alreadySeen = {range:{id:{gte:json.rawJSON(id)}}};
      must.push({range:{created_at:{lte:Number(time)}}}, {bool:{must_not:[
        {bool:{must:[sameTime, alreadySeen]}},
      ]}});
    }
    const marker = randomUUID();
    const request = {
      table, query:{bool:{must}}, limit:limit + 1,
      sort:[{created_at:'desc'}, {id:'desc'}],
      _source:['user_id','conversation_id','message_id','role','created_at'],
      highlight:{fields:['body'], before_match:marker, after_match:marker, limit:160, limit_passages:1},
    };
    try {
      const response = await this.client.post('search', JSON.stringify(request), AbortSignal.timeout(2000)) as {
        error?: unknown; timed_out?: boolean; hits?: {hits: Hit[]};
      };
      const hits = response.hits?.hits;
      if (response.error || response.timed_out || !Array.isArray(hits) || hits.length > limit + 1) throw unavailable();
      const items = hits.slice(0, limit).map(({_source: row, highlight}) => {
        const {user_id, conversation_id, message_id, role, created_at} = row;
        if (user_id !== userId || typeof conversation_id !== 'string' || typeof message_id !== 'string' ||
            !message_id || !Number.isSafeInteger(created_at) || (role !== 1 && role !== 2) ||
            typeof highlight?.body?.[0] !== 'string') throw unavailable();
        return {
          conversationId: conversation_id, messageId: message_id, role: role === 1 ? 'user' : 'assistant',
          createdAt: new Date(created_at).toISOString(), ...snippet(highlight.body[0], marker),
        };
      });
      const last = hits[limit - 1]?._source;
      const nextCursor = hits.length > limit && last
        ? last.created_at + '|' + documentId(userId, last.conversation_id, last.message_id) : null;
      return {items, nextCursor, hasMore:nextCursor !== null};
    } catch {
      throw unavailable();
    }
  }
}
