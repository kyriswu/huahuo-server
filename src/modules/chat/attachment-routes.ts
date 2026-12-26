import { Type, type Static } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import { success } from '../../contracts/envelope.js';
import { Id, Strict } from '../identity/schemas.js';
import { DomainError } from '../identity/store.js';
import type { ChatAttachments } from './attachments.js';
import { FileReadProperties } from '../file-documents/reader.js';

const message = { threadId: Id, messageId: Id };
const resource = { ...message, resourceId: Id };
const prepare = Type.Object({ ...resource, statusOnly: Type.Optional(Type.Boolean()), retryOfTaskId: Type.Optional(Id) }, Strict);
const read = Type.Object({...resource,...FileReadProperties}, Strict);
const refs = Type.Union([
  Type.Object({ action: Type.Literal('commit'), ...message,
    attachments: Type.Array(Type.Object({ resourceId: Id, sourceMessageId: Type.Optional(Id) }, Strict), { minItems: 1, maxItems: 9 }) }, Strict),
  Type.Object({ action: Type.Literal('remove'), ...resource }, Strict),
]);
const config = { internalApi: { auth: 'trusted-scope', runtimeSettings: true } } as const;

const toolConfig = { internalApi: { ...config.internalApi, chatExecution: true } } as const;

export function registerInternalChatAttachmentRoutes(app: FastifyInstance, service: ChatAttachments) {
  app.post<{ Body: Static<typeof prepare> }>('/chat/attachments/prepare', { config, schema: { body: prepare } }, async (req, reply) => {
    if (!req.authScope) throw new DomainError(401, 'UNAUTHORIZED');
    const result = await service.prepare(req.authScope, req.body);
    return reply.code(result.state === 'processing' ? 202 : 200).send(success(result, req.id));
  });
  app.post<{ Body: Static<typeof refs> }>('/chat/attachments/refs', { config: toolConfig, schema: { body: refs } }, async req => {
    if (!req.authScope) throw new DomainError(401, 'UNAUTHORIZED');
    if (req.authScope.chatExecution && req.body.action !== 'commit') throw new DomainError(401, 'CHAT_EXECUTION_EXPIRED');
    const result = req.body.action === 'commit' ? await service.commit(req.authScope, req.body)
      : await service.removeDraft(req.authScope, req.body);
    return success(result, req.id);
  });
  app.post<{ Body: Static<typeof read> }>('/chat/attachments/read', { config: toolConfig, schema: { body: read } }, async req => {
    if (!req.authScope) throw new DomainError(401, 'UNAUTHORIZED');
    return success(await service.read(req.authScope, req.body), req.id);
  });
}
