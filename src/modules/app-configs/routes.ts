import { Type, type Static } from '@sinclair/typebox';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { ErrorSchema, success } from '../../contracts/envelope.js';
import { DomainError } from '../../lib/domain-error.js';
import type { AdminRouteGuard } from '../admin/routes.js';
import { Envelope, Strict } from '../identity/schemas.js';
import { appConfigKeyPattern, isAppConfigKey } from './constraints.js';
import { configFilesPath, configObjectNamePattern } from './files.js';
import { AppConfigItem, DeleteConfigBody, PublicConfig } from './model.js';
import { registerTemplateRoutes } from './template-routes.js';
import type { AppConfigs } from './service.js';

const keyParams = Type.Object({ key: Type.String({ pattern: appConfigKeyPattern }) }, Strict);
const maxPublicKeys = 50;
const publicConfigQuery = Type.Object({
  keys: Type.Optional(Type.Array(Type.String({ minLength: 1 }), {
    minItems: 1, maxItems: maxPublicKeys,
    description: '配置键区分大小写。用英文逗号分隔或重复传 keys，合计最多 50 个键，重复键只返回一次。',
  })),
}, Strict);
function publicResponse(reply: FastifyReply, result: Awaited<ReturnType<AppConfigs['publicView']>>) {
  if (result.cacheable) reply.header('Cache-Control', 'private, max-age=60');
  return success(result.data, reply.request.id);
}

export function registerAppConfigRoutes(app: FastifyInstance, configs: AppConfigs) {
  app.get<{ Querystring: Static<typeof publicConfigQuery> }>('/app-config', {
    schema: {
      summary: 'App 展示配置',
      description: '登录前可读取。不传 keys 时返回全部已发布的公开配置。传入 keys 时只返回匹配的公开配置，保留原始 JSON 类型，未命中任何键时返回空对象。包含随机值时每次请求重新抽取，返回字符串数组。普通随机不重复，分组随机按组顺序合并，组内不重复，组间可重复，响应不缓存。',
      querystring: publicConfigQuery,
      response: { 200: Envelope(PublicConfig), 400: ErrorSchema, 500: ErrorSchema, 503: ErrorSchema },
    },
  }, async (req, reply) => {
    const keys = req.query.keys?.flatMap(group => group.split(','));
    if (keys && keys.length > maxPublicKeys) throw new DomainError(400, 'BAD_REQUEST');
    if (keys && !keys.every(isAppConfigKey)) throw new DomainError(400, 'APP_CONFIG_KEY_INVALID');
    return publicResponse(reply, await configs.publicView(keys && [...new Set(keys)]));
  });

  app.get<{ Params: { key: string } }>('/app-config/:key', {
    schema: {
      summary: '按键读取公开的 App 展示配置',
      description: '登录前可读取。data 只包含指定的配置键，值保留原始 JSON 类型。随机值字段每次请求重新抽取，返回字符串数组。普通随机不重复，分组随机按组顺序合并，组内不重复，组间可重复，响应不缓存。键不存在、未发布或需要登录时均返回 404。',
      params: keyParams,
      querystring: Type.Object({}, Strict),
      response: { 200: Envelope(PublicConfig), 400: ErrorSchema, 404: ErrorSchema, 500: ErrorSchema, 503: ErrorSchema },
    },
  }, async (req, reply) => {
    const { key } = req.params;
    if (!isAppConfigKey(key)) throw new DomainError(400, 'APP_CONFIG_KEY_INVALID');
    return publicResponse(reply, await configs.publicByKey(key));
  });

  app.get<{ Params: { key: string; name: string } }>(configFilesPath + '/:key/:name', {
    schema: {
      summary: '读取 App 展示配置中的文件',
      description: '公开和登录后配置中的托管文件均可通过完整地址免登录读取。只要该键的已发布内容仍引用此文件，原地址就持续有效。每次请求返回 302，请保存原地址并跟随跳转。失去引用后返回 404。',
      params: Type.Object({
        key: Type.String({ pattern: appConfigKeyPattern }), name: Type.String({ pattern: configObjectNamePattern }),
      }, Strict),
      querystring: Type.Object({}, Strict),
      response: { 302: Type.Null({ description: 'Location 为有效期 300 秒的 OSS 签名地址，响应禁止缓存。' }), 400: ErrorSchema, 404: ErrorSchema, 503: ErrorSchema },
    },
  }, async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (!isAppConfigKey(req.params.key)) throw new DomainError(404, 'APP_CONFIG_FILE_NOT_FOUND');
    return reply.redirect(await configs.fileLocation(req.params.key, req.params.name), 302);
  });
}

export function registerAppConfigAdminRoutes(app: FastifyInstance, configs: AppConfigs, guard: AdminRouteGuard) {
  registerTemplateRoutes(app, configs.templates, guard);
  const path = '/admin/api/v1/app-configs';
  const mutationErrors = { 400: ErrorSchema, 401: ErrorSchema, 403: ErrorSchema, 409: ErrorSchema };
  app.get(path, {
    onRequest: guard.auth,
    schema: {
      querystring: Type.Object({}, Strict),
      response: { 200: Envelope(Type.Object({ items: Type.Array(AppConfigItem) }, Strict)), 400: ErrorSchema, 401: ErrorSchema },
    },
  }, async req => success(await configs.listAdmin(guard.scope(req)), req.id));

  app.delete<{ Params: { key: string }; Body: DeleteConfigBody }>(path + '/:key', {
    onRequest: [guard.auth, guard.csrf],
    preValidation: async req => {
      if (!isAppConfigKey(req.params.key)) throw new DomainError(400, 'APP_CONFIG_KEY_INVALID');
      if (!Number.isInteger(req.body?.expectedRevision)) throw new DomainError(400, 'BAD_REQUEST');
    },
    schema: {
      params: keyParams, body: DeleteConfigBody,
      response: { 200: Envelope(Type.Object({ deleted: Type.Boolean() }, Strict)), ...mutationErrors },
    },
  }, async req => success(await configs.remove(guard.scope(req), req.params.key, req.body.expectedRevision, req.id), req.id));
}
