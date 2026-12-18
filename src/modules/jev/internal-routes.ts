import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import type { Socket } from 'node:net';
import { Type } from '@sinclair/typebox';
import { success, failure } from '../../contracts/envelope.js';
import { withRequestCancellation } from '../../http/request-cancellation.js';
import { JevError, type JevInput } from '../../lib/jev/index.js';
import { jevBody, requestLimit, validBody } from '../../lib/jev/contracts.js';
import { DomainError } from '../identity/store.js';
import type { JevService } from './service.js';

// A deployment must authenticate the connection and allowlist the workload. No header fallback.
export type VerifyJevWorkload = (socket: Socket) => Promise<string | undefined>;

export function registerJevRoutes(app: FastifyInstance, service: JevService, verify?: VerifyJevWorkload) {
  const identities = new WeakMap<FastifyRequest, string>();
  const route = {
    bodyLimit: requestLimit,
    schema: { body: jevBody, querystring: Type.Object({}, { additionalProperties: false }) },
    // Reject non-string criteria before Fastify's default AJV coercion can change them.
    validatorCompiler: ({ httpPart }: { httpPart?: string }) => (data: unknown) =>
      (httpPart === 'body' ? validBody(data) : !!data && !Object.keys(data).length)
        ? { value: data } : { error: new DomainError(400, 'JEV_INPUT_INVALID') },
  };
  const handler = async (request: FastifyRequest, reply: FastifyReply) => withRequestCancellation(reply, async signal => {
    const input = request.body as JevInput;
    try {
      const workload = identities.get(request);
      const data = workload
        ? await service.evaluateService(workload, input, { signal })
        : await service.evaluate(request.authScope!, input, { signal });
      return success(data, request.id);
    } catch (error) {
      if (!(error instanceof JevError)) throw error;
      return reply.code(error.statusCode).send(failure(error.code, 'Jev evaluation failed', request.id, false));
    }
  });
  app.post('/jev/evaluate', { ...route, config: { internalApi: { auth: 'trusted-scope' } } }, handler);
  if (verify) app.post('/jev/service/evaluate', {
    ...route, config: { internalApi: { auth: 'workload', authorize: async request => {
      const identity = await verify(request.raw.socket);
      if (!identity) throw new DomainError(403, 'FORBIDDEN');
      identities.set(request, identity);
    } } },
  }, handler);
}
