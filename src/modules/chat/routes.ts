import { Type, type Static } from '@sinclair/typebox';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { ErrorSchema, success } from '../../contracts/envelope.js';
import { idempotencyKey } from '../identity/routes.js';
import { Envelope, Id, Strict } from '../identity/schemas.js';
import { readTrustedScope } from '../identity/trusted-scope.js';
import { DomainError } from '../identity/store.js';
import { chatSearchMessage, chatSearchRole, maxChatSummaryChars } from './model.js';
import type { ChatService } from './service.js';

const base = '/api/v1/chat';
const ids = Type.Object({ id: Id }, Strict);
const empty = Type.Object({}, Strict);
const pageSize = Type.Optional(Type.Integer({minimum:1,maximum:100}));
const listQuery = Type.Object({cursor: Type.Optional(Type.String({maxLength:100})), limit:pageSize}, Strict);
const envelope = (fields: Parameters<typeof Type.Object>[0]) => Envelope(Type.Object(fields));
const nullableText = Type.Union([Type.String(),Type.Null()]);
const conversationSummary = Type.Union([Type.String({maxLength:maxChatSummaryChars}),Type.Null()]);
const searchBody = Type.Object({
  keyword: Type.String({minLength:1, maxLength:128, pattern:'^(?![\\s\\S]*\\u0000)[\\s\\S]*\\S'}),
  limit: Type.Optional(Type.Integer({minimum:1, maximum:50})),
  cursor: Type.Optional(Type.Union([Type.String({minLength:1, maxLength:35}), Type.Null()])),
}, Strict);
const searchHit = Type.Object({
  conversationId:Id, conversationTitle:Type.String(), messageId:Type.String(), role:chatSearchRole,
  createdAt:Type.String(), snippet:Type.String(),
  highlights:Type.Array(Type.Object({start:Type.Integer(), end:Type.Integer()})),
});
const errors = {400:ErrorSchema,401:ErrorSchema,404:ErrorSchema,409:ErrorSchema,413:ErrorSchema,503:ErrorSchema};
const scopeOf = (req: FastifyRequest) => readTrustedScope(req.headers,req.id);
type Params = Static<typeof ids>;

export function registerChatRoutes(app: FastifyInstance, service: ChatService) {
  app.post<{Body:Static<typeof searchBody>}>(base + '/messages/search', {
    preValidation: async req => {
      if (typeof req.body?.keyword !== 'string' || (req.body.cursor != null && typeof req.body.cursor !== 'string'))
        throw new DomainError(400, 'CHAT_SEARCH_INVALID');
    },
    schema:{body:searchBody, response:{200:envelope({
      items:Type.Array(searchHit), nextCursor:nullableText, hasMore:Type.Boolean(),
    }), ...errors}},
  }, async (req,reply) => {
    reply.header('Cache-Control', 'no-store');
    const {keyword, limit = 20, cursor} = req.body;
    return success(await service.search(scopeOf(req), keyword.trim(), limit, cursor ?? undefined), req.id);
  });
  const conversations = base + '/conversations';
  app.post(conversations, {schema:{body:empty,response:{201:envelope({conversationId:Id}),...errors}}},
    async (req,reply) => reply.code(201).send(success(await service.create(scopeOf(req),idempotencyKey(req,'required')!),req.id)));
  app.get<{Querystring:Static<typeof listQuery>}>(conversations, {schema:{querystring:listQuery,response:{200:envelope({
    items:Type.Array(Type.Object({conversationId:Id,title:Type.String(),summary:conversationSummary,lastMessageAt:Type.String(),pendingRunId:Type.Optional(Id)})),nextCursor:nullableText}),...errors}}},
  async req => success(await service.conversations(scopeOf(req),req.query.cursor,req.query.limit ?? 30),req.id));
  app.patch<{Params:Params;Body:{title:string}}>(conversations+'/:id', {
    preValidation: async req => {
      if (typeof req.body?.title !== 'string') throw new DomainError(400, 'CHAT_TITLE_INVALID');
    },
    schema:{params:ids,body:Type.Object({title:Type.String()},Strict),response:{200:envelope({conversationId:Id,title:Type.String()}),...errors}},
  }, async req => success(await service.rename(scopeOf(req), req.params.id, req.body.title), req.id));
  app.delete<{Params:Params}>(conversations+'/:id',{schema:{params:ids,response:{202:envelope({conversationId:Id}),...errors}}},
    async (req,reply) => {
      if (await service.remove(scopeOf(req),req.params.id)) return reply.code(204).send();
      return reply.code(202).send(success({conversationId:req.params.id},req.id));
    });
}

const recordHuoxBody = Type.Object({
  conversationId:Id, title:Type.String({maxLength:48}), messageAt:Type.String({format:'date-time'}),
  summary:Type.Optional(conversationSummary),
  searchMessages:Type.Optional(Type.Array(chatSearchMessage,{minItems:1, maxItems:2})),
}, Strict);

export function registerInternalChatConversationRoutes(app: FastifyInstance, service: Pick<ChatService, 'recordHuoxMessage'>) {
  app.post<{Body:Static<typeof recordHuoxBody>}>('/chat/conversations/record', {
    config:{internalApi:{auth:'trusted-scope', chatExecution: true,runtimeSettings:true}},
    preValidation:async req=>{
      if (typeof req.body?.title !== 'string' || typeof req.body?.messageAt !== 'string' ||
          (req.body.summary != null && typeof req.body.summary !== 'string') ||
          (req.body.searchMessages !== undefined && (!Array.isArray(req.body.searchMessages) ||
            req.body.searchMessages.some(message => typeof message?.messageId !== 'string' ||
              typeof message.text !== 'string' || typeof message.createdAt !== 'string'))))
        throw new DomainError(400, 'CHAT_CONVERSATION_RECORD_INVALID');
    },
    schema:{body:recordHuoxBody,response:{200:envelope({conversationId:Id}),...errors}},
  },async req=>{
    if (!req.authScope) throw new DomainError(401, 'UNAUTHORIZED');
    return success(await service.recordHuoxMessage(req.authScope,req.body),req.id);
  });
}
