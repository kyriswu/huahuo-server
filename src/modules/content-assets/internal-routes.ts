import { Type } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import { success } from '../../contracts/envelope.js';
import { Id, Strict } from '../identity/schemas.js';
import { DomainError } from '../identity/store.js';
import type { ContentAssetService } from './service.js';

const chatAssetBody = Type.Object({ contentAssetId: Id }, Strict);

export function registerInternalContentAssetRoutes(app: FastifyInstance, assets: Pick<ContentAssetService, 'readForChat'>) {
  app.post<{ Body: { contentAssetId: string } }>(
    '/content-assets/read',
    { schema: { body: chatAssetBody }, config: { internalApi: { auth: 'trusted-scope' } } },
    async request => {
      if (!request.authScope) throw new DomainError(401, 'UNAUTHORIZED');
      return success(await assets.readForChat(request.authScope, request.body.contentAssetId), request.id);
    },
  );
}
