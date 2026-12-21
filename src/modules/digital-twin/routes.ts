import { Type, type Static } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import { success } from '../../contracts/envelope.js';
import { Envelope, Nullable, Strict } from '../identity/schemas.js';
import type { DigitalTwin } from './service.js';

const dimension = Type.Union([Type.Literal('deep_positioning'), Type.Literal('language_style')]);
const document = { markdown: Type.String({ minLength: 1, maxLength: 200000 }),
  sourceThreadId: Type.String({ minLength: 1, maxLength: 512 }) };
const receipt = { version: Type.Integer({ minimum: 1 }), updatedAt: Type.String({ format: 'date-time' }) };
const read = Type.Object({ dimension }, Strict);
const save = Type.Object({ dimension, ...document }, Strict);
const config = { internalApi: { auth: 'trusted-scope', chatExecution: true } } as const;
const querystring = Type.Object({}, Strict);

export function registerDigitalTwinRoutes(app: FastifyInstance, service: Pick<DigitalTwin, 'read' | 'save'>) {
  app.post<{ Body: Static<typeof read> }>('/digital-twin/read', { config,
    schema: { querystring, body: read, response: {
      200: Envelope(Type.Object({ dimension, document: Nullable(Type.Object({ ...document, ...receipt }, Strict)) }, Strict)),
    } },
  }, async req => success(await service.read(req.authScope!, req.body.dimension), req.id));

  app.post<{ Body: Static<typeof save> }>('/digital-twin/save', { config,
    schema: { querystring, body: save, response: { 200: Envelope(Type.Object({ dimension, ...receipt }, Strict)) } },
  }, async req => success(await service.save(req.authScope!, req.body), req.id));
}
