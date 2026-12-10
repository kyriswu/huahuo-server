import { Type, type Static } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import { ErrorSchema, success } from '../../contracts/envelope.js';
import type { AdminRouteGuard } from '../admin/routes.js';
import { idempotencyKey } from '../identity/routes.js';
import { Envelope, Strict } from '../identity/schemas.js';
import type { AdminRedemptionCodes } from './admin-service.js';
import { maxRedemptionIssueCount } from './issuance.js';

const ListQuery = Type.Object({
  page: Type.Optional(Type.Integer({ minimum: 1, maximum: 2_147_483_647 })),
  pageSize: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
}, Strict);
const CodeList = Type.Object({
  items: Type.Array(Type.Object({
    redemptionCode: Type.String(),
    grantDays: Type.Integer({ minimum: 1 }),
    redeemed: Type.Boolean(),
    createdAt: Type.String({ format: 'date-time' }),
  })),
  total: Type.Integer({ minimum: 0 }),
  page: Type.Integer({ minimum: 1 }),
  pageSize: Type.Integer({ minimum: 1 }),
});
const GenerateBody = Type.Object({
  count: Type.Integer({ minimum: 1, maximum: maxRedemptionIssueCount }),
  grantDays: Type.Integer({ minimum: 1, maximum: 2_147_483_647 }),
}, Strict);
const errors = { 400: ErrorSchema, 401: ErrorSchema, 403: ErrorSchema, 503: ErrorSchema };

export function registerRedemptionCodeAdminRoutes(app: FastifyInstance, codes: AdminRedemptionCodes, guard: AdminRouteGuard) {
  const path = '/admin/api/v1/redemption-codes';
  app.get<{ Querystring: Static<typeof ListQuery> }>(path, {
    onRequest: guard.auth,
    schema: { querystring: ListQuery, response: { 200: Envelope(CodeList), ...errors } },
  }, async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const { page = 1, pageSize = 20 } = req.query;
    return success(await codes.list(guard.scope(req), page, pageSize), req.id);
  });

  app.post<{ Body: Static<typeof GenerateBody> }>(path, {
    onRequest: [guard.auth, guard.csrf],
    schema: {
      body: GenerateBody,
      response: { 200: Envelope(Type.Object({ count: Type.Integer({ minimum: 1 }) })), ...errors, 409: ErrorSchema },
    },
  }, async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    return success(await codes.generate(guard.scope(req), req.body, idempotencyKey(req, 'required')!, req.id), req.id);
  });
}
