import { Type } from '@sinclair/typebox';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { ErrorSchema, success } from '../../contracts/envelope.js';
import { idempotencyKey } from '../identity/routes.js';
import { Envelope, Id, Nullable, Strict } from '../identity/schemas.js';
import { readTrustedScope } from '../identity/trusted-scope.js';
import { taskErrors, TaskSchema } from '../tasks/routes.js';
import { questionnaireSchema, submissionSchema, type Submission } from './questionnaire.js';
import { resultSchema } from './result.js';
import type { BasicPositioning } from './service.js';

const base = '/api/v1/me/basic-positioning';
const querystring = Type.Object({}, Strict);
const report = Type.Object({ analysisId: Id, resultSchemaVersion: Type.String(), ...resultSchema.properties }, Strict);
const status = Type.Object({ latestTask: Nullable(TaskSchema), report: Nullable(report) }, Strict);
const scope = (req: FastifyRequest) => readTrustedScope(req.headers, req.id);

export function registerBasicPositioning(app: FastifyInstance, service: BasicPositioning) {
  app.get(base, { schema: { querystring, response: { 200: Envelope(status), ...taskErrors } } },
    async (req, reply) => {
      reply.header('Cache-Control', 'no-store');
      idempotencyKey(req, 'forbidden');
      return success(await service.get(scope(req)), req.id);
    });

  app.get(base + '/questionnaire', {
    schema: { querystring, response: { 200: Envelope(questionnaireSchema), ...taskErrors } },
  }, async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    idempotencyKey(req, 'forbidden');
    return success(await service.questionnaire(scope(req)), req.id);
  });

  app.post<{ Body: Submission }>(base + '/analyses', {
    bodyLimit: 320 * 1024,
    schema: { querystring, body: submissionSchema, response: {
      202: Envelope(Type.Object({ taskId: Id }, Strict)), ...taskErrors, 413: ErrorSchema,
    } },
  }, async (req, reply) => {
    const task = await service.submit(scope(req), idempotencyKey(req, 'required')!, req.body);
    return reply.header('Cache-Control', 'no-store').code(202).send(success(task, req.id));
  });
}
