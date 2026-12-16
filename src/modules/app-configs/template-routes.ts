import { Type, type Static } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import { ErrorSchema, success } from '../../contracts/envelope.js';
import type { AdminRouteGuard } from '../admin/routes.js';
import { Envelope, Id, Strict } from '../identity/schemas.js';
import { readTrustedScope } from '../identity/trusted-scope.js';
import { appConfigKeyPattern } from './constraints.js';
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
