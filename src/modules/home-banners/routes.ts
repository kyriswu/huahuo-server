import { Type } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import { ErrorSchema, success } from '../../contracts/envelope.js';
import type { AdminRouteGuard } from '../admin/routes.js';
import { Envelope, Id, Strict } from '../identity/schemas.js';
import { readTrustedScope } from '../identity/trusted-scope.js';
import { AdminBanner, BannerItem, BannerSaveBody, type BannerSaveInput } from './model.js';
import { maxEncodedImageLength } from './image-limits.js';
import type { HomeBanners } from './service.js';

export function registerHomeBannerRoutes(app: FastifyInstance, banners: HomeBanners) {
  app.get('/api/v1/home/banners', {
    schema: {
      summary: '首页轮播图列表',
      description: '登录后获取已上架的轮播图。按返回顺序展示，无上架项时 items 为空数组。',
      querystring: Type.Object({}, Strict),
      response: { 200: Envelope(Type.Object({ items: Type.Array(BannerItem) })), 400: ErrorSchema, 401: ErrorSchema, 503: ErrorSchema },
    },
  }, async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    return success(await banners.listPublished(readTrustedScope(req.headers, req.id)), req.id);
  });
}

export function registerHomeBannerAdminRoutes(app: FastifyInstance, banners: HomeBanners, guard: AdminRouteGuard) {
  const path = '/admin/api/v1/home-banners';
  app.get(path, {
    preHandler: guard.auth,
    schema: { response: { 200: Envelope(Type.Object({ items: Type.Array(AdminBanner) })), 401: ErrorSchema } },
  }, async req => success(await banners.listAdmin(guard.scope(req)), req.id));

  app.put(path + '/:id', {
    onRequest: [guard.auth, guard.csrf],
    bodyLimit: maxEncodedImageLength + 32 * 1024,
    schema: {
      params: Type.Object({ id: Id }, Strict), body: BannerSaveBody,
      response: { 200: Envelope(AdminBanner), 400: ErrorSchema, 401: ErrorSchema, 403: ErrorSchema, 409: ErrorSchema,
        413: ErrorSchema, 502: ErrorSchema, 503: ErrorSchema },
    },
  }, async req => success(await banners.save(guard.scope(req), (req.params as { id: string }).id, req.body as BannerSaveInput, req.id), req.id));

  app.delete<{ Params: { id: string }; Body: { revision: number } }>(path + '/:id', {
    onRequest: [guard.auth, guard.csrf],
    schema: {
      params: Type.Object({ id: Id }, Strict),
      body: Type.Object({ revision: Type.Integer({ minimum: 1, maximum: 2147483647 }) }, Strict),
      response: { 200: Envelope(Type.Object({ deleted: Type.Literal(true) })), 400: ErrorSchema, 401: ErrorSchema,
        403: ErrorSchema, 404: ErrorSchema, 409: ErrorSchema },
    },
  }, async req => success(await banners.remove(guard.scope(req), req.params.id, req.body.revision, req.id), req.id));
}
