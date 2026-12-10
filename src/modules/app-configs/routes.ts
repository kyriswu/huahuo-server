import { Type } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import { ErrorSchema, success } from '../../contracts/envelope.js';
import { DomainError } from '../../lib/domain-error.js';
import type { AdminRouteGuard } from '../admin/routes.js';
import { Envelope, Strict } from '../identity/schemas.js';
import { appConfigKeyPattern, isAppConfigKey } from './constraints.js';
import { configFilesPath, configObjectNamePattern } from './files.js';
import { maxConfigFileBase64Length } from './file-limits.js';
import { AppConfigItem, DeleteConfigBody, PublicConfig, SaveConfigBody, SaveConfigFileBody } from './model.js';
import type { AppConfigs } from './service.js';

export function registerAppConfigRoutes(app: FastifyInstance, configs: AppConfigs) {
  app.get('/app-config', {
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

  app.get<{ Params: { key: string; name: string } }>(configFilesPath + '/:key/:name', {
    schema: {
      summary: '读取 App 展示配置中的文件',
      description: '使用已公开配置中保存的完整文件地址，无需登录。配置值可以是单个链接，也可以在 JSON 对象或数组的任意字段保存链接。仅当前配置引用的文件可跳转到短期 OSS 签名地址。',
      params: Type.Object({
        key: Type.String({ pattern: appConfigKeyPattern }), name: Type.String({ pattern: configObjectNamePattern }),
      }, Strict),
      querystring: Type.Object({}, Strict),
      response: { 302: Type.Null({ description: 'Location 为短期 OSS 签名下载地址。' }), 400: ErrorSchema, 404: ErrorSchema, 503: ErrorSchema },
    },
  }, async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (!isAppConfigKey(req.params.key)) throw new DomainError(404, 'APP_CONFIG_FILE_NOT_FOUND');
    return reply.redirect(await configs.fileLocation(req.params.key, req.params.name), 302);
  });
}

export function registerAppConfigAdminRoutes(app: FastifyInstance, configs: AppConfigs, guard: AdminRouteGuard) {
  const path = '/admin/api/v1/app-configs';
  const params = Type.Object({ key: Type.String({ pattern: appConfigKeyPattern }) }, Strict);
  const mutationErrors = { 400: ErrorSchema, 401: ErrorSchema, 403: ErrorSchema, 409: ErrorSchema };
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
      params, body: SaveConfigBody,
      response: { 200: Envelope(AppConfigItem), ...mutationErrors },
    },
  }, async req => success(await configs.save(guard.scope(req), req.params.key, req.body, req.id), req.id));

  app.put<{ Params: { key: string }; Body: SaveConfigFileBody }>(path + '/:key/file', {
    onRequest: [guard.auth, guard.csrf],
    bodyLimit: maxConfigFileBase64Length + 16 * 1024,
    preValidation: async req => {
      if (!isAppConfigKey(req.params.key)) throw new DomainError(400, 'APP_CONFIG_KEY_INVALID');
      if (!Number.isInteger(req.body?.expectedRevision) || typeof req.body.filename !== 'string'
        || typeof req.body.fileBase64 !== 'string' || (req.body.label !== undefined && typeof req.body.label !== 'string')) {
        throw new DomainError(400, 'BAD_REQUEST');
      }
      if (req.body.fileBase64.length > maxConfigFileBase64Length) throw new DomainError(413, 'APP_CONFIG_FILE_TOO_LARGE');
    },
    schema: {
      params, body: SaveConfigFileBody,
      response: { 200: Envelope(AppConfigItem), ...mutationErrors, 413: ErrorSchema, 502: ErrorSchema, 503: ErrorSchema },
    },
  }, async req => success(await configs.saveFile(guard.scope(req), req.params.key, req.body, req.id), req.id));

  app.delete<{ Params: { key: string }; Body: DeleteConfigBody }>(path + '/:key', {
    onRequest: [guard.auth, guard.csrf],
    preValidation: async req => {
      if (!isAppConfigKey(req.params.key)) throw new DomainError(400, 'APP_CONFIG_KEY_INVALID');
      if (!Number.isInteger(req.body?.expectedRevision)) throw new DomainError(400, 'BAD_REQUEST');
    },
    schema: {
      params, body: DeleteConfigBody,
      response: { 200: Envelope(Type.Object({ deleted: Type.Boolean() }, Strict)), ...mutationErrors },
    },
  }, async req => success(await configs.remove(guard.scope(req), req.params.key, req.body.expectedRevision, req.id), req.id));
}
