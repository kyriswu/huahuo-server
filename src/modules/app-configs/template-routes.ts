import { Type, type Static } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import { ErrorSchema, success } from '../../contracts/envelope.js';
import type { AdminRouteGuard } from '../admin/routes.js';
import { Envelope, Id, Strict } from '../identity/schemas.js';
import { readTrustedScope } from '../identity/trusted-scope.js';
import { appConfigKeyPattern } from './constraints.js';
import { configPartBytes } from './file-limits.js';
import { PublicConfig, type JsonValue } from './model.js';
import type { Definition } from './template.js';
import type { TemplateStore } from './template-store.js';

const keyParams = Type.Object({ key: Type.String({ pattern: appConfigKeyPattern }) }, Strict);
const revision = Type.Integer({ minimum: 1, maximum: 2147483647 });
const label = Type.String({ minLength: 1, maxLength: 120 });
const templateBody = Type.Object(
  {
    name: label,
    revision: Type.Integer({ minimum: 0, maximum: 2147483647 }),
    definition: Type.Unsafe<Definition>({ type: 'object' }),
  },
  Strict
);
const binding = Type.Object(
  {
    label,
    templateId: Id,
    templateRevision: revision,
    expectedRevision: Type.Optional(revision),
    accessScope: Type.Union([Type.Literal('public'), Type.Literal('authenticated')]),
  },
  Strict
);
const upload = Type.Object(
  {
    revision,
    templateRevision: revision,
    rowId: Id,
    fieldKey: Type.String({ pattern: appConfigKeyPattern }),
    filename: Type.String({ minLength: 1, maxLength: 255 }),
    size: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
  },
  Strict
);
const cancel = Type.Object({ ticket: Type.String({ minLength: 1, maxLength: 8192 }) }, Strict);
const records = Type.Object(
  {
    revision,
    templateRevision: Type.Optional(revision),
    rows: Type.Array(
      Type.Object(
        {
          id: Id,
          enabled: Type.Boolean(),
          data: Type.Unsafe<Record<string, JsonValue>>({ type: 'object' }),
        },
        Strict
      ),
      { maxItems: 200 }
    ),
  },
  Strict
);

type Params = { key: string };
export function registerTemplateRoutes(app: FastifyInstance, store: TemplateStore, guard: AdminRouteGuard) {
  const path = '/admin/api/v1/app-config-templates';
  const configs = '/admin/api/v1/app-configs/:key';
  const write = { onRequest: [guard.auth, guard.csrf] };
  app.get(path, { onRequest: guard.auth }, async (req) => success(await store.list(guard.scope(req)), req.id));
  app.put<{ Params: Params; Body: Static<typeof templateBody> }>(
    path + '/:key',
    {
      ...write,
      schema: { params: keyParams, body: templateBody },
    },
    async (req) => success(await store.save(guard.scope(req), req.params.key, req.body, req.id), req.id)
  );
  app.delete<{ Params: Params; Body: { revision: number } }>(
    path + '/:key',
    {
      ...write,
      schema: { params: keyParams, body: Type.Object({ revision }, Strict) },
    },
    async (req) => success(await store.remove(guard.scope(req), req.params.key, req.body.revision, req.id), req.id)
  );
  app.post<{ Params: Params; Body: Static<typeof binding> }>(
    configs + '/template',
    {
      ...write,
      schema: { params: keyParams, body: binding },
    },
    async (req) => success(await store.bind(guard.scope(req), req.params.key, req.body, req.id), req.id)
  );
  app.register(async (uploads) => {
    const url = configs + '/uploads';
    uploads.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: configPartBytes },
      (_req, body, done) => done(null, body));
    uploads.post<{ Params: Params; Body: Static<typeof upload> }>(
      url,
      { ...write, schema: { params: keyParams, body: upload } },
      async (req) => success(await store.startUpload(guard.scope(req), req.params.key, req.body), req.id)
    );
    uploads.put<{ Params: Params; Body: Buffer }>(
      url,
      { ...write, bodyLimit: configPartBytes, schema: { params: keyParams } },
      async (req) => success(await store.uploads.part(
        guard.scope(req), req.params.key, req.headers['x-upload-ticket'], req.body
      ), req.id)
    );
    uploads.delete<{ Params: Params; Body: Static<typeof cancel> }>(
      url,
      { ...write, schema: { params: keyParams, body: cancel } },
      async (req) => success(await store.uploads.abort(guard.scope(req), req.params.key, req.body.ticket), req.id)
    );
  });
  app.get<{ Params: Params }>(
    configs + '/records',
    {
      onRequest: guard.auth,
      schema: { params: keyParams },
    },
    async (req) => success(await store.records(guard.scope(req), req.params.key, req.id), req.id)
  );
  app.put<{ Params: Params; Body: Static<typeof records> }>(
    configs + '/records',
    {
      ...write,
      schema: { params: keyParams, body: records },
      bodyLimit: 16 * 1024 * 1024,
    },
    async (req) => success(await store.records(guard.scope(req), req.params.key, req.id, req.body), req.id)
  );
}

export function registerAuthenticatedConfig(app: FastifyInstance, store: TemplateStore) {
  app.get<{ Params: Params }>(
    '/api/v1/app-config/:key',
    {
      schema: {
        summary: '登录后按键读取展示配置',
        description: '需登录。随机值字段每次请求重新抽取，返回字符串数组。普通随机不重复，分组随机按组顺序合并，组内不重复，组间可重复。托管图片和文件返回固定地址，持有地址即可免登录访问。请保存原地址，下载时跟随 302 跳转。',
        params: keyParams,
        querystring: Type.Object({}, Strict),
        response: {
          200: Envelope(PublicConfig),
          400: ErrorSchema,
          401: ErrorSchema,
          404: ErrorSchema,
          503: ErrorSchema,
        },
      },
    },
    async (req) => success(await store.readAuthenticated(readTrustedScope(req.headers, req.id), req.params.key), req.id)
  );
}
