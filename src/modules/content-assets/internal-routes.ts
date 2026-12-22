import { Type, type Static } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import { success } from '../../contracts/envelope.js';
import { Id, Strict } from '../identity/schemas.js';
import { DomainError } from '../identity/store.js';
import type { ContentAssetService } from './service.js';
import { FileReadProperties } from '../file-documents/reader.js';
import { MessageAssetsQuery } from './chat-source.js';

const chatAssetBody = Type.Object({ contentAssetId: Id, ...FileReadProperties }, Strict);

export function registerInternalContentAssetRoutes(app: FastifyInstance, assets: Pick<ContentAssetService, 'readForChat' | 'queryMessageAssets'>) {
  app.post<{ Body: MessageAssetsQuery }>('/chat/message-assets/query', {
    config: { internalApi: { auth: 'trusted-scope' } },
    schema: { body: MessageAssetsQuery, querystring: Type.Object({}, Strict) },
    preValidation: async ({ body }) => {
      if (typeof body?.threadId !== 'string' || !Array.isArray(body.messageIds)
        || body.messageIds.some(id => typeof id !== 'string')) throw new DomainError(400, 'BAD_REQUEST');
    },
  }, async request => {
    if (!request.authScope) throw new DomainError(401, 'UNAUTHORIZED');
    return success(await assets.queryMessageAssets(request.authScope, request.body), request.id);
  });
  app.post<{ Body: Static<typeof chatAssetBody> }>(
    '/content-assets/read',
    { schema: { body: chatAssetBody }, config: { internalApi: { auth: 'trusted-scope', chatExecution: true } } },
    async request => {
      if (!request.authScope) throw new DomainError(401, 'UNAUTHORIZED');
      const {contentAssetId,...selection}=request.body;
      return success(await assets.readForChat(request.authScope, contentAssetId,selection), request.id);
    },
  );
}
