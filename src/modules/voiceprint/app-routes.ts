import { Type, type Static } from '@sinclair/typebox';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { maxCandidates } from '../../integrations/voiceprint/store.js';
import { ErrorSchema, success } from '../../contracts/envelope.js';
import { DomainError, type Scope } from '../identity/store.js';
import { idempotencyKey } from '../identity/routes.js';
import { Envelope, Id, Strict } from '../identity/schemas.js';
import { readTrustedScope } from '../identity/trusted-scope.js';
import { MutationSchema } from '../tasks/routes.js';
import { voiceprintName, type Voiceprints } from './people.js';

const base = '/api/v1/voiceprints';
const params = Type.Object({ personId: Id }, Strict);
const version = Type.String({ pattern: '^[1-9][0-9]{0,18}$' });
const label = Type.String({ maxLength: 256 });
const person = Type.Object({ personId: Id, isSelf: Type.Boolean(), displayName: label, version }, Strict);
const state = { enabled: Type.Boolean(), effective: Type.Boolean() };
const count = Type.Integer({ minimum: 0, maximum: maxCandidates });
const sample = { resourceId: Id, consentVersion: Type.String({ pattern: '^[A-Za-z0-9._-]{1,64}$' }) };
const newEnrollment = Type.Object({ ...sample, isSelf: Type.Boolean(), displayName: Type.Optional(label) }, Strict);
const enrollment = Type.Object(sample, Strict);
const settings = Type.Object({ enabled: Type.Boolean() }, Strict);
const rename = Type.Object({ displayName: label }, Strict);
const errors = { 400: ErrorSchema, 401: ErrorSchema, 403: ErrorSchema, 404: ErrorSchema, 409: ErrorSchema,
  412: ErrorSchema, 413: ErrorSchema, 503: ErrorSchema };
const options = { bodyLimit: 4096, querystring: Type.Object({}, Strict) };
const key = (req: FastifyRequest) => idempotencyKey(req, 'required')!;
function scope(request: FastifyRequest): Scope {
  const user = readTrustedScope(request.headers, request.id);
  if (user.authMethod !== 'bearer') throw new DomainError(401, 'UNAUTHORIZED');
  return user;
}
function expectedVersion(req: FastifyRequest) {
  const header = req.headers['if-match'];
  const match = typeof header === 'string' && /^(?:"([1-9][0-9]{0,18})"|([1-9][0-9]{0,18}))$/u.exec(header);
  if (!match) throw new DomainError(400, 'VOICEPRINT_VERSION_REQUIRED');
  return (match[1] ?? match[2])!;
}

export function registerVoiceprints(app: FastifyInstance, service: Voiceprints) {
  app.get(base, { schema: { querystring: options.querystring, response: {
    200: Envelope(Type.Object({ ...state, eligible: Type.Boolean(), count, limit: Type.Literal(maxCandidates), items: Type.Array(person) })),
    ...errors,
  } } }, async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    return success(await service.list(scope(req)), req.id);
  });

  app.patch<{ Body: Static<typeof settings> }>(base + '/settings', {
    bodyLimit: options.bodyLimit,
    schema: { querystring: options.querystring, body: settings, response: { 200: Envelope(Type.Object(state)), ...errors } },
  }, async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    return success(await service.settings(scope(req), req.body.enabled, key(req)), req.id);
  });

  app.post<{ Body: Static<typeof newEnrollment> }>(base + '/enrollments', {
    bodyLimit: options.bodyLimit,
    schema: { querystring: options.querystring, body: newEnrollment, response: { 202: Envelope(MutationSchema), ...errors } },
  }, async (req, reply) => {
    const owner = scope(req);
    const { displayName, isSelf, ...input } = req.body;
    const result = await service.enroll(owner, input, { isSelf, displayName: voiceprintName(displayName ?? (isSelf ? '我' : '')) }, key(req));
    return reply.header('Cache-Control', 'no-store').code(202).send(success(result, req.id));
  });

  app.post<{ Body: Static<typeof enrollment>; Params: Static<typeof params> }>(base + '/:personId/enrollments', {
    bodyLimit: options.bodyLimit,
    schema: { querystring: options.querystring, params, body: enrollment, response: { 202: Envelope(MutationSchema), ...errors } },
  }, async (req, reply) => {
    const result = await service.enroll(scope(req), req.body,
      { personId: req.params.personId.toLowerCase(), version: expectedVersion(req) }, key(req));
    return reply.header('Cache-Control', 'no-store').code(202).send(success(result, req.id));
  });

  app.patch<{ Body: Static<typeof rename>; Params: Static<typeof params> }>(base + '/:personId', {
    bodyLimit: options.bodyLimit,
    schema: { querystring: options.querystring, params, body: rename, response: { 200: Envelope(person), ...errors } },
  }, async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    return success(await service.rename(scope(req), req.params.personId.toLowerCase(), expectedVersion(req),
      voiceprintName(req.body.displayName), key(req)), req.id);
  });

  app.delete<{ Params: Static<typeof params> }>(base + '/:personId', {
    bodyLimit: options.bodyLimit,
    schema: { querystring: options.querystring, params, response: { 200: Envelope(Type.Object({ personId: Id, count })), ...errors } },
  }, async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    return success(await service.remove(scope(req), req.params.personId.toLowerCase(), expectedVersion(req), key(req)), req.id);
  });
}
