import { Type, type Static } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { activityWindow, type ActivityWindow } from './activity.js';
import type { FastifyInstance } from 'fastify';
import { success } from '../../contracts/envelope.js';
import { Id, Strict } from '../identity/schemas.js';
import { DomainError } from '../identity/store.js';
import type { ContentAssetService } from './service.js';
import { FileReadProperties } from '../file-documents/reader.js';
import { MessageAssetsQuery } from './chat-source.js';
import type { AssetTemplateImages } from '../ai-templates/asset-images.js';
import { withRequestCancellation } from '../../http/request-cancellation.js';

const chatAssetBody = Type.Object({ contentAssetId: Id, ...FileReadProperties }, Strict);
const recordingStatusBody = Type.Object({ contentAssetId: Id }, Strict);

export function registerInternalContentAssetRoutes(app: FastifyInstance, assets: Pick<ContentAssetService, 'readForChat' | 'queryMessageAssets' | 'assetActivity' | 'recordingStatusForChat'>, images: Pick<AssetTemplateImages, 'resolve'>) {
  app.post<{ Body: { contentAssetId: string } }>('/content-assets/recording-status', {
    config: { internalApi: { auth: 'trusted-scope', chatExecution: true } },
    schema: { body: recordingStatusBody, querystring: Type.Object({}, Strict) },
    preValidation: async ({ body }) => {
      if (typeof body?.contentAssetId !== 'string' || Object.keys(body).length !== 1)
        throw new DomainError(400, 'BAD_REQUEST');
    },
  }, async request => {
    if (!request.authScope) throw new DomainError(401, 'UNAUTHORIZED');
    return success(await assets.recordingStatusForChat(request.authScope, request.body.contentAssetId), request.id);
  });
  app.post<{ Body: ActivityWindow }>('/content-assets/activity', {
    config: { internalApi: { auth: 'trusted-scope', chatExecution: true } },
    schema: { body: activityWindow, querystring: Type.Object({}, Strict) },
    preValidation: async request => {
      if (!Value.Check(activityWindow, request.body) || request.body.days + (request.body.offsetDays ?? 0) > 62)
        throw new DomainError(400, 'ASSET_ACTIVITY_WINDOW_INVALID');
    },
  }, async (request, reply) => {
    const scope = request.authScope;
    if (!scope) throw new DomainError(401, 'UNAUTHORIZED');
    return withRequestCancellation(reply, async signal =>
      success(await assets.assetActivity(scope, request.body, signal), request.id));
  });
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
    async (request, reply) => {
      const scope = request.authScope;
      if (!scope) throw new DomainError(401, 'UNAUTHORIZED');
      const {contentAssetId,...selection}=request.body;
      const result = await assets.readForChat(scope, contentAssetId,selection);
      if (!('sourceParts' in result) || !result.sourceParts) return success(result, request.id);
      const { sourceParts, ...receipt } = result;
      // Creative assets contain owned original resources; no temporary external uploads.
      const { content } = await withRequestCancellation(reply, signal => images.resolve(scope, sourceParts, signal));
      reply.header('Cache-Control', 'no-store');
      return success({ ...receipt, modelContent: content }, request.id);
    },
  );
}
