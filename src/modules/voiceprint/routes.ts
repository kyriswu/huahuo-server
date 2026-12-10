import { Type, type Static } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import { success, ErrorSchema } from '../../contracts/envelope.js';
import { maxCandidates } from '../../integrations/voiceprint/store.js';
import { Envelope, Id, Nullable, Strict } from '../identity/schemas.js';
import type { VoiceprintService } from './service.js';

const resource = { resourceId: Id };
const personId = Type.String({ pattern: '^[A-Za-z0-9_-]{1,128}$' });
const person = Type.Object({ personId }, Strict);
const enrollment = Type.Object({ ...resource, consentVersion: Type.String({ pattern: '^[A-Za-z0-9._-]{1,64}$' }) }, Strict);
const recognition = Type.Object({ ...resource,
  personIds: Type.Optional(Type.Array(personId, { maxItems: maxCandidates, uniqueItems: true })) }, Strict);
const decision = Type.Object({
  status: Type.Union([Type.Literal('matched'), Type.Literal('unknown')]),
  personId: Nullable(personId), score: Nullable(Type.Number({ minimum: -1, maximum: 1 })),
}, Strict);
const errors = { 400: ErrorSchema, 401: ErrorSchema, 404: ErrorSchema, 409: ErrorSchema, 413: ErrorSchema,
  422: ErrorSchema, 429: ErrorSchema, 502: ErrorSchema, 503: ErrorSchema };
const options = { config: { internalApi: { auth: 'trusted-scope', runtimeSettings: true } as const }, bodyLimit: 4096 };

export function registerVoiceprintRoutes(internal: FastifyInstance, service: VoiceprintService) {
  internal.put<{ Params: Static<typeof person>; Body: Static<typeof enrollment> }>('/voiceprints/:personId', {
    ...options,
    schema: { params: person, body: enrollment,
      response: { 200: Envelope(Type.Object({ personId, modelId: Type.String() }, Strict)), ...errors } },
  }, async request => success(await service.enroll(request.authScope!, request.params.personId,
    request.body.resourceId.toLowerCase(), request.body.consentVersion), request.id));

  internal.post<{ Body: Static<typeof recognition> }>('/voiceprints/match', {
    ...options, schema: { body: recognition, response: { 200: Envelope(decision), ...errors } },
  }, async request => success(await service.recognize(request.authScope!, request.body.resourceId.toLowerCase(),
    request.body.personIds), request.id));

  internal.delete<{ Params: Static<typeof person> }>('/voiceprints/:personId', {
    ...options, schema: { params: person, response: { 200: Envelope(person), ...errors } },
  }, async request => success(await service.forget(request.authScope!, request.params.personId), request.id));
}
