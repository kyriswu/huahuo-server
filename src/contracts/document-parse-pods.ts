import { Type, type Static } from '@sinclair/typebox';
import { Strict } from '../modules/identity/schemas.js';

const Timestamp = Type.Union([Type.String({ format: 'date-time' }), Type.Null()]);
const Quantity = Type.Union([Type.Number({ minimum: 0 }), Type.Null()]);
const Resources = Type.Object({ requested: Quantity, limit: Quantity, used: Quantity }, Strict);
const DocumentParsePod = Type.Object({
  name: Type.String(),
  poolId: Type.Union([Type.String(), Type.Null()]),
  state: Type.Union([
    Type.Literal('pending'), Type.Literal('starting'), Type.Literal('ready'),
    Type.Literal('terminating'), Type.Literal('failed'), Type.Literal('completed'), Type.Literal('unknown'),
  ]),
  reason: Type.Union([Type.String(), Type.Null()]),
  createdAt: Timestamp,
  scheduledAt: Timestamp,
  readyAt: Timestamp,
  cpu: Resources,
  memory: Resources,
  gpu: Type.Boolean(),
}, Strict);

export const DocumentParsePodList = Type.Object({
  status: Type.Union([Type.Literal('available'), Type.Literal('unconfigured'), Type.Literal('unavailable')]),
  items: Type.Array(DocumentParsePod, { maxItems: 50 }),
}, Strict);
export type DocumentParsePod = Static<typeof DocumentParsePod>;
export type DocumentParsePodList = Static<typeof DocumentParsePodList>;
