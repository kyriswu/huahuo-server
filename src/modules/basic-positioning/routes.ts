import { Type, type Static } from '@sinclair/typebox';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { ErrorSchema, success } from '../../contracts/envelope.js';
import { idempotencyKey } from '../identity/routes.js';
import { Envelope, Id, Nullable, Strict } from '../identity/schemas.js';
import { readTrustedScope } from '../identity/trusted-scope.js';
import { taskErrors, TaskSchema } from '../tasks/routes.js';
import { answerSchema, question, questionId } from './questionnaire.js';
import { resultSchema } from './result.js';
import type { BasicPositioning } from './service.js';

const base = '/api/v1/me/basic-positioning';
const querystring = Type.Object({}, Strict);
const version = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const revision = Type.Object({ expectedVersion: version }, Strict);
const body = Type.Object({ ...revision.properties, answer: Type.String({ maxLength: 2000 }) }, Strict);
const params = Type.Object({ questionId }, Strict);
const progress = {
  questionnaireVersion: Type.String(), businessMode: Nullable(Type.Union([Type.Literal('business'), Type.Literal('no_business')])),
  currentQuestion: Nullable(question), answers: Type.Array(answerSchema), version, deferredAt: Nullable(Type.String()),
};
const report = Type.Object({ analysisId: Id, resultSchemaVersion: Type.String(), ...resultSchema.properties }, Strict);
const errors = { ...taskErrors, 413: ErrorSchema };
const response = { 200: Envelope(Type.Object(progress, Strict)), ...errors };
const scope = (req: FastifyRequest) => readTrustedScope(req.headers, req.id);
const key = (req: FastifyRequest) => idempotencyKey(req, 'required')!;

export function registerBasicPositioning(app: FastifyInstance, service: BasicPositioning) {
  app.get(base, { schema: { querystring, response: {
    200: Envelope(Type.Object({ ...progress, latestTask: Nullable(TaskSchema), report: Nullable(report) }, Strict)), ...errors,
  } } }, async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    idempotencyKey(req, 'forbidden');
    return success(await service.get(scope(req)), req.id);
  });
  app.put<{ Params: Static<typeof params>; Body: Static<typeof body> }>(base + '/answers/:questionId', {
    bodyLimit: 32768, schema: { querystring, params, body, response },
  }, async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    return success(await service.save(scope(req), key(req), req.body.expectedVersion,
      { questionId: req.params.questionId, answer: req.body.answer }), req.id);
  });
  app.post<{ Body: Static<typeof revision> }>(base + '/defer', {
    schema: { querystring, body: revision, response },
  }, async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    return success(await service.save(scope(req), key(req), req.body.expectedVersion), req.id);
  });
  app.post<{ Body: Static<typeof revision> }>(base + '/analyses', {
    schema: { querystring, body: revision, response: { 202: Envelope(Type.Object({ taskId: Id }, Strict)), ...errors } },
  }, async (req, reply) => {
    const task = await service.submit(scope(req), key(req), req.body.expectedVersion);
    return reply.header('Cache-Control', 'no-store').code(202).send(success(task, req.id));
  });
}
