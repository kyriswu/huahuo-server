import { Type, type Static } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import { success } from '../../contracts/envelope.js';
import { Id, Strict } from '../identity/schemas.js';
import { DomainError } from '../identity/store.js';
import type { ContentAssetService } from './service.js';
import { FileReadProperties } from '../file-documents/reader.js';

const chatAssetBody = Type.Object({ contentAssetId: Id, ...FileReadProperties }, Strict);

export function registerInternalContentAssetRoutes(app: FastifyInstance, assets: Pick<ContentAssetService, 'readForChat'>) {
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
