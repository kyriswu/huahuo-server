import { Type } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import { ErrorSchema, success } from '../../contracts/envelope.js';
import { Envelope, Id, Strict } from '../identity/schemas.js';
import { readTrustedScope } from '../identity/trusted-scope.js';
import type { RecorderMembershipRedemption } from './service.js';

export function registerRecorderMembershipRedemption(app: FastifyInstance, service: RecorderMembershipRedemption) {
  const timestamp = Type.String({ format: 'date-time' });
  app.post<{ Body: { redemptionCode: string } }>('/api/v1/membership/redemptions', {
    schema: {
      summary: '兑换已绑定录音卡的购机会员',
      body: Type.Object({ redemptionCode: Type.String({ minLength: 1, maxLength: 32 }) }, Strict),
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
