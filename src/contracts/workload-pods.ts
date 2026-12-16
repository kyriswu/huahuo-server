import { Type, type Static } from '@sinclair/typebox';
import { Strict } from '../modules/identity/schemas.js';

const Timestamp = Type.Union([Type.String({ format: 'date-time' }), Type.Null()]);
const Quantity = Type.Union([Type.Number({ minimum: 0 }), Type.Null()]);
const Resources = Type.Object({ requested: Quantity, limit: Quantity, used: Quantity }, Strict);
const WorkloadPod = Type.Object({
  name: Type.String(),
  nodeName: Type.Union([Type.String(), Type.Null()]),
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

export const WorkloadPodList = Type.Object({
  status: Type.Union([Type.Literal('available'), Type.Literal('unconfigured'), Type.Literal('unavailable')]),
  items: Type.Array(WorkloadPod, { maxItems: 50 }),
}, Strict);
export type WorkloadPod = Static<typeof WorkloadPod>;
export type WorkloadPodList = Static<typeof WorkloadPodList>;

export const WorkloadPodHistoryList = Type.Object({
  items: Type.Array(Type.Object({
    ...WorkloadPod.properties,
    uid: Type.String(),
    endedAt: Type.String({ format: 'date-time' }),
  }, Strict), { maxItems: 100 }),
}, Strict);
export type WorkloadPodHistoryList = Static<typeof WorkloadPodHistoryList>;
