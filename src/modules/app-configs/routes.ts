import { Type } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import { ErrorSchema, success } from '../../contracts/envelope.js';
import { DomainError } from '../../lib/domain-error.js';
import type { AdminRouteGuard } from '../admin/routes.js';
import { Envelope, Strict } from '../identity/schemas.js';
import { appConfigKeyPattern, isAppConfigKey } from './constraints.js';
import { AppConfigItem, PublicConfig, SaveConfigBody } from './model.js';
import type { AppConfigs } from './service.js';

export const publicAppConfigPath = '/api/v1/app-config';
export function registerAppConfigRoutes(app: FastifyInstance, configs: AppConfigs) {
  app.get(publicAppConfigPath, {
    onSend: async (_req, reply, payload) => {
      if (reply.statusCode === 200) reply.header('Cache-Control', 'private, max-age=60');
      return payload;
    },
    schema: {
      summary: 'App 展示配置',
      description: '登录前可读取。data 的每个字段名为已公开的配置键，字段值保留保存时的 JSON 类型。没有已公开配置时返回空对象。',
      querystring: Type.Object({}, Strict),
      response: { 200: Envelope(PublicConfig), 400: ErrorSchema, 500: ErrorSchema, 503: ErrorSchema },
    },
  }, async req => success(await configs.publicView(), req.id));
}

export function registerAppConfigAdminRoutes(app: FastifyInstance, configs: AppConfigs, guard: AdminRouteGuard) {
  const path = '/admin/api/v1/app-configs';
  app.get(path, {
    onRequest: guard.auth,
    schema: {
      querystring: Type.Object({}, Strict),
      response: { 200: Envelope(Type.Object({ items: Type.Array(AppConfigItem) }, Strict)), 400: ErrorSchema, 401: ErrorSchema },
    },
  }, async req => success(await configs.listAdmin(guard.scope(req)), req.id));

  app.put<{ Params: { key: string }; Body: SaveConfigBody }>(path + '/:key', {
    onRequest: [guard.auth, guard.csrf],
    preValidation: async req => {
      if (!isAppConfigKey(req.params.key)) throw new DomainError(400, 'APP_CONFIG_KEY_INVALID');
      // Preserve the raw JSON types before Fastify validates the body with coercion enabled.
      if (!Number.isInteger(req.body?.expectedRevision) || !Object.hasOwn(req.body, 'value')
        || req.body.label !== undefined && typeof req.body.label !== 'string') {
        throw new DomainError(400, 'BAD_REQUEST');
      }
    },
    schema: {
      params: Type.Object({ key: Type.String({ pattern: appConfigKeyPattern }) }, Strict), body: SaveConfigBody,
      response: { 200: Envelope(AppConfigItem), 400: ErrorSchema, 401: ErrorSchema, 403: ErrorSchema, 409: ErrorSchema },
    },
  }, async req => success(await configs.save(guard.scope(req), req.params.key, req.body, req.id), req.id));
}
