import { Type, type Static } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import { success, ErrorSchema } from '../../contracts/envelope.js';
import { RecordingProcessingSchema } from '../funasr/recording-status.js';
import { idempotencyKey } from '../identity/routes.js';
import { readTrustedScope } from '../identity/trusted-scope.js';
import { Id, Envelope, Strict, Text } from '../identity/schemas.js';
import type { ContentAssetService } from '../content-assets/service.js';
import { checkDeviceId } from '../recorder-bindings/service.js';
import { assertRecordingDuration, RECORDER_SOURCE_KIND } from './source.js';

const path = '/api/v1/recorder-recordings';
const deviceId = Text(128);
const recordingKey = Text(256);
const durationMs = Type.Integer({minimum: 1, maximum: Number.MAX_SAFE_INTEGER});
const archiveBody = Type.Object({
  sourceKind: Type.Literal(RECORDER_SOURCE_KIND), deviceId, uploadId: Id, recordingKey, title: Type.Optional(Text(240)), durationMs: Type.Optional(durationMs),
}, Strict);
const listQuery = Type.Object({deviceId}, Strict);
const listItem = Type.Object({
  recordingKey,
  contentAssetId: Id,
  etag: Type.String(),
  status: Type.Union([Type.Literal('synced'), Type.Literal('deleted')]),
  recordedAt: Type.Union([Type.String({pattern: '^\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}:\\d{2}$'}), Type.Null()]),
  durationMs: Type.Union([durationMs, Type.Null()]),
  sizeBytes: Type.Union([Type.Integer({minimum: 1, maximum: Number.MAX_SAFE_INTEGER}), Type.Null()]),
}, Strict);
const statusFields = {
  recordingKey,
  status: Type.Union([Type.Literal('not_synced'), Type.Literal('synced'), Type.Literal('deleted')]),
  contentAssetId: Type.Union([Id, Type.Null()]), resourceId: Type.Union([Id, Type.Null()]),
};
const errors = {400: ErrorSchema, 401: ErrorSchema, 404: ErrorSchema, 409: ErrorSchema, 410: ErrorSchema, 503: ErrorSchema};
const empty = Type.Object({}, Strict);

export function registerRecorderSyncRoutes(app: FastifyInstance, assets: ContentAssetService) {
  app.get<{Querystring: Static<typeof listQuery>}>(path, {
    schema: {querystring: listQuery, response: {
      200: Envelope(Type.Object({items: Type.Array(listItem)}, Strict)), 400: ErrorSchema, 401: ErrorSchema, 404: ErrorSchema,
    }},
  }, async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const scope = readTrustedScope(req.headers, req.id);
    idempotencyKey(req, 'forbidden');
    return success(await assets.listRecordings(scope, req.query.deviceId), req.id);
  });
  app.post<{Body: Static<typeof archiveBody>}>(path, {
    // These values must retain their original JSON types when validated.
    preValidation: async req => {
      if (req.body?.deviceId !== undefined) checkDeviceId(req.body.deviceId);
      assertRecordingDuration(req.body?.durationMs);
    },
    schema: {querystring: empty, body: archiveBody,
      response: {200: Envelope(Type.Object({...statusFields, processing: Type.Optional(RecordingProcessingSchema)}, Strict)), ...errors}},
  }, async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const scope = readTrustedScope(req.headers, req.id);
    const {deviceId, ...input} = req.body;
    return success(await assets.archiveRecording(scope, deviceId, input, idempotencyKey(req, 'required')!), req.id);
  });
}
