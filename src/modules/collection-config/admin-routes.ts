import { Type } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import { ErrorSchema, success } from '../../contracts/envelope.js';
import type { AdminRouteGuard } from '../admin/routes.js';
import { Envelope, Id, Strict } from '../identity/schemas.js';
import { clockPattern, maxCount, maxTimes, platforms, type Plan } from './plan.js';
import { providerLabels, type CollectionVendor } from './providers.js';
import type { CollectionConfig } from './service.js';

const count = Type.Integer({minimum: 1, maximum: maxCount});
// A single nullable type prevents Ajv's anyOf coercion of a rejected zero to null.
const override = Type.Unsafe<number | null>({type: ['integer','null'], minimum: 1, maximum: maxCount});
const vendorIds = Object.keys(providerLabels);
const vendor = Type.String({enum: vendorIds});
const optionalVendor = Type.Unsafe<CollectionVendor | null>({type: ['string','null'], enum: [...vendorIds, null]});
const providers = Type.Object({search: vendor, detail: vendor, fallback: optionalVendor, media: optionalVendor}, Strict);
const plan = Type.Object({
  enabled: Type.Boolean(),
  times: Type.Array(Type.String({pattern: clockPattern}), {minItems: 1, maxItems: maxTimes}),
  platforms: Type.Array(Type.Object({
    platform: Type.Union(platforms.map(key => Type.Literal(key))), enabled: Type.Boolean(), defaultCount: count,
    providers, topics: Type.Array(Type.Object({tagId: Id, count: override}, Strict)),
  }, Strict), {minItems: platforms.length, maxItems: platforms.length}),
}, Strict);
const revision = Type.String({pattern: '^[a-f0-9]{64}$'});
const response = {
  200: Envelope(Type.Object({revision, plan, topics: Type.Array(Type.Object({
    id: Id, path: Type.Array(Type.String(), {minItems: 2, maxItems: 2}), available: Type.Boolean(),
  }))})),
  400: ErrorSchema, 401: ErrorSchema, 403: ErrorSchema, 409: ErrorSchema, 413: ErrorSchema, 503: ErrorSchema,
};

export function registerCollectionConfigRoutes(app: FastifyInstance, service: CollectionConfig, guard: AdminRouteGuard) {
  const path = '/admin/api/v1/collection-config';
  app.get(path, {onRequest: guard.auth, schema: {response}}, async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    return success(await service.read(guard.scope(req)), req.id);
  });
  app.put<{Body: {revision: string; plan: Plan}}>(path, {
    onRequest: [guard.auth, guard.csrf], bodyLimit: 4 * 1024 * 1024,
    schema: {body: Type.Object({revision, plan}, Strict), response},
  }, async req => success(await service.save(guard.scope(req), req.body.plan, req.body.revision, req.id), req.id));
}
