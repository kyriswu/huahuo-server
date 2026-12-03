import { Type, type Static } from '@sinclair/typebox';

const Count = Type.Integer({ minimum: 0 });
const Timestamp = Type.Integer({ minimum: 0, maximum: 8_640_000_000_000_000 });

export const ComputeStatusSchema = Type.Object({
  target: Type.Object({
    kind: Type.Literal('ack-node-pool'),
    device: Type.Union([Type.Literal('cpu'), Type.Literal('gpu')]),
    regionId: Type.String(),
    clusterId: Type.String(),
    nodePoolId: Type.String(),
    name: Type.Union([Type.String(), Type.Null()]),
  }, { additionalProperties: false }),
  state: Type.Union([
    Type.Literal('standby'), Type.Literal('waiting_for_capacity'), Type.Literal('request_unconfirmed'),
    Type.Literal('provisioning'), Type.Literal('warming_up'), Type.Literal('startup_timeout'),
    Type.Literal('ready'), Type.Literal('working'), Type.Literal('idle'), Type.Literal('releasing'),
    Type.Literal('release_timeout'), Type.Literal('observation_unavailable'),
  ]),
  queued: Count,
  active: Count,
  nodes: Type.Union([Type.Object({ actual: Count, desired: Count }, { additionalProperties: false }), Type.Null()]),
  submissionSlots: Type.Union([Type.Integer({ minimum: 1 }), Type.Null()]),
  releaseEligibleAt: Type.Union([Timestamp, Type.Null()]),
  observedAt: Timestamp,
}, { additionalProperties: false });

export type ComputeStatus = Static<typeof ComputeStatusSchema>;
