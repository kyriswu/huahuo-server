import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { Type, type Static } from '@sinclair/typebox';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { ErrorSchema, success } from '../../contracts/envelope.js';
import { idempotencyKey } from '../identity/routes.js';
import { Envelope, Id, Strict } from '../identity/schemas.js';
import { readTrustedScope } from '../identity/trusted-scope.js';
import { DomainError, type Scope } from '../identity/store.js';
import { executionStep } from './execution.js';
import { chatInput, maxChatSummaryChars } from './model.js';
import type { ChatService } from './service.js';

const base = '/api/v1/chat';
const ids = Type.Object({ id: Id }, Strict);
const empty = Type.Object({}, Strict);
const pageSize = Type.Optional(Type.Integer({minimum:1,maximum:100}));
const listQuery = Type.Object({cursor: Type.Optional(Type.String({maxLength:100})), limit:pageSize}, Strict);
const historyQuery = Type.Object({cursor: Type.Optional(Type.Integer({minimum:1, maximum:2147483647})), limit:pageSize}, Strict);
const sendBody = Type.Object({input:chatInput}, Strict);
const envelope = (fields: Parameters<typeof Type.Object>[0]) => Envelope(Type.Object(fields));
const nullableText = Type.Union([Type.String(),Type.Null()]);
const conversationSummary = Type.Union([Type.String({maxLength:maxChatSummaryChars}),Type.Null()]);
const runView = {startedAt:Type.String({format:'date-time'}),runId:Id,conversationId:Id,messageId:Id,assistantMessageId:Id,state:Type.String(),phase:Type.String(),errorCode:nullableText,answer:nullableText};
const historyInput = Type.Union([Type.Object({type:Type.Literal('text'),text:Type.String()}),
  Type.Object({type:Type.Union([Type.Literal('image'),Type.Literal('file')]),resourceId:Id,fileName:Type.String(),text:Type.Optional(Type.String())})]);
const historyItem = Type.Object({startedAt:Type.String({format:'date-time'}),runId:Id,messageId:Id,role:Type.Union([Type.Literal('user'),Type.Literal('assistant')]),
  state:Type.String(),phase:Type.String(),errorCode:nullableText,input:Type.Optional(historyInput),text:Type.Optional(Type.String()),
  steps:Type.Optional(Type.Array(executionStep))});
const errors = {400:ErrorSchema,401:ErrorSchema,404:ErrorSchema,409:ErrorSchema,413:ErrorSchema,503:ErrorSchema};
const scopeOf = (req: FastifyRequest) => readTrustedScope(req.headers,req.id);
type Params = Static<typeof ids>;

async function* events(service: ChatService, scope: Scope, id: string, after: number, signal: AbortSignal) {
  let cursor = after, heartbeat = Date.now();
  while (!signal.aborted) {
    const run = await service.run(scope, id).catch(error => {
      if (error instanceof DomainError && error.code === 'CHAT_RUN_NOT_FOUND') return null;
      throw error;
    });
    if (!run) return;
    const chunks = await service.chunks(scope, id, cursor);
    for (const chunk of chunks) {
      cursor = chunk.sequence;
      const kind = chunk.step ? 'step' : 'delta';
      yield 'id: ' + cursor + '\nevent: ' + kind + '\ndata: ' + JSON.stringify(chunk.step ?? {text:chunk.text}) + '\n\n';
    }
    if (chunks.length === 128) continue;
    if (['succeeded','failed','cancelled','reconciling'].includes(run.state)) {
      const kind = run.state === 'succeeded' ? 'result' : 'error';
      const { nextEventId, ...result } = run;
      if (cursor < nextEventId)
        yield 'id: ' + nextEventId + '\nevent: ' + kind + '\ndata: ' + JSON.stringify(result) + '\n\n';
      return;
    }
    if (Date.now() - heartbeat > 15_000) { heartbeat = Date.now(); yield ': keep-alive\n\n'; }
    await delay(500, undefined, {signal}).catch(() => undefined);
  }
}

export function registerChatRoutes(app: FastifyInstance, service: ChatService) {
  const conversations = base + '/conversations';
  app.post(conversations, {schema:{body:empty,response:{201:envelope({conversationId:Id}),...errors}}},
    async (req,reply) => reply.code(201).send(success(await service.create(scopeOf(req),idempotencyKey(req,'required')!),req.id)));
  app.get<{Querystring:Static<typeof listQuery>}>(conversations, {schema:{querystring:listQuery,response:{200:envelope({
    items:Type.Array(Type.Object({conversationId:Id,title:Type.String(),summary:conversationSummary,lastMessageAt:Type.String()})),nextCursor:nullableText}),...errors}}},
  async req => success(await service.conversations(scopeOf(req),req.query.cursor,req.query.limit ?? 30),req.id));
  app.patch<{Params:Params;Body:{title:string}}>(conversations+'/:id', {
    preValidation: async req => {
      if (typeof req.body?.title !== 'string') throw new DomainError(400, 'CHAT_TITLE_INVALID');
    },
    schema:{params:ids,body:Type.Object({title:Type.String()},Strict),response:{200:envelope({conversationId:Id,title:Type.String()}),...errors}},
  }, async req => success(await service.rename(scopeOf(req), req.params.id, req.body.title), req.id));
  app.delete<{Params:Params}>(conversations+'/:id',{schema:{params:ids,response:{202:envelope({conversationId:Id}),204:Type.Null(),...errors}}},
    async (req,reply) => {
      if (await service.remove(scopeOf(req),req.params.id)) return reply.code(204).send();
      return reply.code(202).send(success({conversationId:req.params.id},req.id));
    });
  const messages = conversations + '/:id/messages';
  app.post<{Params:Params;Body:Static<typeof sendBody>}>(messages, {
    // The server enables scalar coercion for URL parameters. Preserve JSON types for message content.
    preValidation: async req => {
      const input = req.body?.input;
      if (input && (typeof input.type !== 'string' || (input.text !== undefined && typeof input.text !== 'string') ||
          (input.type !== 'text' && typeof input.resourceId !== 'string')))
        throw new DomainError(400, 'CHAT_INPUT_INVALID');
    },
    schema:{params:ids,body:sendBody,response:{
    202:envelope({messageId:Id,runId:Id,conversationId:Id}),...errors}}},
  async (req,reply) => reply.code(202).send(success(await service.send(scopeOf(req),req.params.id,req.body.input,idempotencyKey(req,'required')!),req.id)));
  app.get<{Params:Params;Querystring:Static<typeof historyQuery>}>(messages,{schema:{params:ids,querystring:historyQuery,response:{
    200:envelope({items:Type.Array(historyItem),nextCursor:Type.Union([Type.Integer(),Type.Null()])}),...errors}}},
  async req => success(await service.messages(scopeOf(req),req.params.id,req.query.cursor,req.query.limit ?? 30),req.id));
  const runs = base + '/runs/:id';
  app.get<{Params:Params}>(runs,{schema:{params:ids,response:{200:envelope(runView),...errors}}},
    async req => success(await service.run(scopeOf(req),req.params.id),req.id));
  const shutdown = new AbortController();
  app.addHook('preClose', async () => shutdown.abort());
  app.get<{Params:Params}>(runs+'/events',{schema:{params:ids,response:{200:{content:{
    'text/event-stream':{schema:Type.String()}}},...errors}}},async(req,reply)=>{
    const scope = scopeOf(req), id = req.params.id, after = req.headers['last-event-id'] ?? '0';
    if (typeof after !== 'string' || !/^\d{1,10}$/u.test(after) || Number(after)>2147483647) throw new DomainError(400,'CHAT_CURSOR_INVALID');
    await service.run(scope,id);
    const disconnect = new AbortController();
    reply.raw.once('close', () => disconnect.abort());
    const signal = AbortSignal.any([disconnect.signal,shutdown.signal]);
    return reply.type('text/event-stream; charset=utf-8').header('Cache-Control','no-store, no-transform')
      .header('X-Accel-Buffering','no').send(Readable.from(events(service,scope,id,Number(after),signal)));
  });
}

const recordHuoxBody = Type.Object({
  conversationId:Id, title:Type.String({maxLength:48}), messageAt:Type.String({format:'date-time'}),
  summary:Type.Optional(conversationSummary),
}, Strict);

export function registerInternalChatConversationRoutes(app: FastifyInstance, service: Pick<ChatService, 'recordHuoxMessage'>) {
  app.post<{Body:Static<typeof recordHuoxBody>}>('/chat/conversations/record', {
    config:{internalApi:{auth:'trusted-scope',runtimeSettings:true}},
    preValidation:async req=>{
      if (typeof req.body?.title !== 'string' || typeof req.body?.messageAt !== 'string' ||
          (req.body.summary != null && typeof req.body.summary !== 'string'))
        throw new DomainError(400, 'CHAT_CONVERSATION_RECORD_INVALID');
    },
    schema:{body:recordHuoxBody,response:{200:envelope({conversationId:Id}),...errors}},
  },async req=>{
    if (!req.authScope) throw new DomainError(401, 'UNAUTHORIZED');
    return success(await service.recordHuoxMessage(req.authScope,req.body),req.id);
  });
}
