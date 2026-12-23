import { Type } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import { ErrorSchema, success } from '../../contracts/envelope.js';
import { DomainError } from '../../lib/domain-error.js';
import { idempotencyKey } from '../identity/routes.js';
import { Envelope, Strict } from '../identity/schemas.js';
import { readTrustedScope } from '../identity/trusted-scope.js';
import type { SpeechService } from './service.js';

export const speechCredentialsPath = '/api/v1/speech/credentials';
export function registerSpeechRoutes(app: FastifyInstance, service: SpeechService) {
  app.post(speechCredentialsPath, {
    bodyLimit: 1024,
    schema: {
      tags: ['Speech'], summary: '领取腾讯云实时语音识别临时凭证',
      description: '需登录；无请求体及查询参数。仅授权 RealtimeRecognition。时间戳单位为秒。临时凭证不代表花火会话，退出登录不会撤销已经下发的腾讯云凭证。',
      security: [{ bearerAuth: [] }],
      querystring: Type.Object({}, Strict),
      response: { 200: Envelope(Type.Object({
        appId: Type.String(), tmpSecretId: Type.String(), tmpSecretKey: Type.String(), token: Type.String(),
        expiresAt: Type.Integer(), serverTime: Type.Integer(),
      }, Strict)), 400: ErrorSchema, 401: ErrorSchema, 413: ErrorSchema, 429: ErrorSchema, 503: ErrorSchema },
    },
  }, async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const scope = readTrustedScope(req.headers, req.id);
    idempotencyKey(req, 'forbidden');
    if (req.body !== undefined) throw new DomainError(400, 'BAD_REQUEST');
    return success(await service.credentials(scope), req.id);
  });
}
