import { compressLargeJson } from '../../http/compress-json.js';
import { Type, type Static } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import { ErrorSchema, success } from '../../contracts/envelope.js';
import type { AdminRouteGuard } from '../admin/routes.js';
import { Envelope, Id, Nullable, Strict, Text } from '../identity/schemas.js';
import type { SystemTags } from './service.js';
import { Display, BackgroundChange, FontColor } from './contracts.js';
import { registerTagFiles } from './backgrounds.js';
import { maxTagImportRows } from './plan.js';

const Tag = Type.Object({
  display: Display, path: Type.Array(Type.String()), available: Type.Boolean(),
  id: Id, parentId: Nullable(Id), name: Type.String(), code: Type.String(), description: Nullable(Type.String()),
  sortOrder: Type.Integer(), enabled: Type.Boolean(),
});
const Manual = Type.Object({
  featured: Type.Optional(Type.Boolean()), fontColor: FontColor, background: BackgroundChange,
  parentId: Type.Optional(Id), name: Text(80), description: Type.Optional(Type.String({maxLength: 500})),
  code: Type.Optional(Type.String({pattern: '^[A-Za-z][A-Za-z0-9_-]{0,63}$'})),
  sortOrder: Type.Optional(Type.Integer({minimum: 0, maximum: 2147483647})),
}, Strict);
const Cell = Type.String({maxLength: 1024});
const Rows = Type.Array(Type.Object({
  row: Type.Integer({minimum: 2, maximum: 1048576}), category: Cell, topic: Type.Optional(Cell), subtopic: Type.Optional(Cell),
  code: Type.Optional(Cell), description: Type.Optional(Cell), sortOrder: Type.Optional(Cell),
}, Strict), {minItems: 1, maxItems: maxTagImportRows});
const Revision = Type.String({pattern: '^[0-9a-f]{64}$'});
const Preview = Type.Object({rows: Rows}, Strict);
const Commit = Type.Object({rows: Rows, revision: Revision}, Strict);
const Counts = {categories: Type.Integer(), topics: Type.Integer(), subtopics: Type.Integer(), skipped: Type.Integer()};
const Planned = Type.Object({
  ...Counts, revision: Revision, errors: Type.Integer(), implicit: Type.Array(Type.String()),
  lines: Type.Array(Type.Object({
    row: Type.Integer(), category: Type.String(), topic: Type.String(), subtopic: Type.String(), status: Type.String(), message: Type.String(),
  })),
});
const Target = Type.Object({id: Id}, Strict);
const Change = Type.Object({
  featured: Type.Optional(Type.Boolean()), fontColor: FontColor, background: BackgroundChange,
  revision: Revision, name: Text(80), description: Type.String({maxLength: 500}), enabled: Type.Boolean(),
  sortOrder: Type.Integer({minimum: 0, maximum: 2147483647}),
}, Strict);
const Remove = Type.Object({revision: Revision}, Strict);
const errors = {400: ErrorSchema, 401: ErrorSchema, 403: ErrorSchema, 404: ErrorSchema, 409: ErrorSchema, 413: ErrorSchema, 503: ErrorSchema};
const changed = {200: Envelope(Type.Object({changed: Type.Boolean()})), ...errors};
const saved = {200: Envelope(Type.Object(Counts)), ...errors};

export function registerSystemTagAdminRoutes(app: FastifyInstance, tags: SystemTags, guard: AdminRouteGuard) {
  registerTagFiles(app, tags.files, guard);
  const path = '/admin/api/v1/system-tags';
  const write = {onRequest: [guard.auth, guard.csrf]};
  const withImages = {...write, bodyLimit: 10 * 1024 * 1024};
  const batch = {...write, bodyLimit: 2 * 1024 * 1024};
  app.get(path, {
    onRequest: guard.auth, onSend: compressLargeJson, schema: {response: {200: Envelope(Type.Object({items: Type.Array(Tag), revision: Revision})), ...errors}},
  }, async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    return success(await tags.list(guard.scope(req)), req.id);
  });
  app.post<{Body: Static<typeof Manual>}>(path, {
    ...withImages, schema: {body: Manual, response: saved},
  }, async req => success(await tags.create(guard.scope(req), req.body, req.id), req.id));
  app.put<{Params: Static<typeof Target>; Body: Static<typeof Change>}>(path + '/:id', {
    ...withImages, schema: {params: Target, body: Change, response: changed},
  }, async req => success(await tags.change(guard.scope(req), req.params.id, req.body.revision, req.body, req.id), req.id));
  app.delete<{Params: Static<typeof Target>; Body: Static<typeof Remove>}>(path + '/:id', {
    ...write, schema: {params: Target, body: Remove, response: changed},
  }, async req => success(await tags.change(guard.scope(req), req.params.id, req.body.revision, null, req.id), req.id));
  app.post<{Body: Static<typeof Preview>}>(path + '/import/preview', {
    ...batch, schema: {body: Preview, response: {200: Envelope(Planned), ...errors}},
  }, async req => success(await tags.preview(guard.scope(req), req.body.rows), req.id));
  app.post<{Body: Static<typeof Commit>}>(path + '/import', {
    ...batch, schema: {body: Commit, response: saved},
  }, async req => success(await tags.import(guard.scope(req), req.body.rows, req.body.revision, req.id), req.id));
}
