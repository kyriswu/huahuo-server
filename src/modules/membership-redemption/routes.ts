import type pg from 'pg';
import { membershipStatus } from '../membership/status.js';
import { Type } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import { ErrorSchema, success } from '../../contracts/envelope.js';
import { Envelope, Id, Strict } from '../identity/schemas.js';
import { readTrustedScope } from '../identity/trusted-scope.js';
import type { RecorderMembershipRedemption } from './service.js';

export function registerMembershipRoutes(app: FastifyInstance, pool: pg.Pool, service: RecorderMembershipRedemption) {
  const timestamp = Type.String({ format: 'date-time' });
  app.get('/api/v1/membership', {
    schema: {
      summary: '查询当前账号的会员状态',
      querystring: Type.Object({}, Strict),
      response: {
        200: Envelope(Type.Object({ membership: Type.Object({
          membershipId: Type.Union([Id, Type.Null()]),
          levelCode: Type.String(),
          status: Type.String(),
          expiresAt: Type.Union([timestamp, Type.Null()]),
        }, Strict) }, Strict)),
        400: ErrorSchema, 401: ErrorSchema, 503: ErrorSchema,
      },
    },
  }, async request => success(await membershipStatus(pool, readTrustedScope(request.headers, request.id)), request.id));

  app.post<{ Body: { redemptionCode: string } }>('/api/v1/membership/redemptions', {
    schema: {
      summary: '使用兑换码领取购机会员',
      body: Type.Object({ redemptionCode: Type.String({ minLength: 1, maxLength: 32,
        description: '12 位连续兑换码，英文字母大小写均可。',
      }) }, Strict),
      querystring: Type.Object({}, Strict),
      response: {
        200: Envelope(Type.Object({ grantId: Id, levelCode: Type.String(), startsAt: timestamp, expiresAt: timestamp }, Strict)),
        400: ErrorSchema, 401: ErrorSchema, 404: ErrorSchema, 409: ErrorSchema, 503: ErrorSchema,
      },
    },
  }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const scope = readTrustedScope(request.headers, request.id);
    return success(await service.redeem(scope, request.body.redemptionCode), request.id);
  });
}
