import { Type, type Static } from '@sinclair/typebox';
import { Strict } from '../modules/identity/schemas.js';

export const KubernetesNamespace = Type.Union([Type.Literal('ns-applications'), Type.Literal('ns-monitoring')]);
export const KubernetesKind = Type.Union([Type.Literal('Deployment'), Type.Literal('StatefulSet'), Type.Literal('DaemonSet')]);
export const KubernetesName = Type.String({ minLength: 1, maxLength: 253, pattern: '^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$' });
const Uid = Type.String({ minLength: 1, maxLength: 128 });
const DateTime = Type.String({ format: 'date-time' });
const MaybeText = Type.Union([Type.String(), Type.Null()]);
const MaybeTime = Type.Union([DateTime, Type.Null()]);
const Count = Type.Integer({ minimum: 0 });
const Availability = Type.Union([Type.Literal('available'), Type.Literal('unconfigured'), Type.Literal('unavailable')]);

const PodState = Type.Union([
  Type.Literal('ready'), Type.Literal('starting'), Type.Literal('pending'), Type.Literal('terminating'),
  Type.Literal('evicted'), Type.Literal('failed'), Type.Literal('completed'), Type.Literal('unknown'),
]);
const PodIdentity = { namespace: KubernetesNamespace, name: KubernetesName, uid: Uid };
export const KubernetesPod = Type.Object({
  ...PodIdentity, state: PodState, nodeName: MaybeText, owner: MaybeText,
  reason: MaybeText, message: MaybeText, createdAt: MaybeTime, restarts: Count,
  containers: Type.Array(Type.String()),
  runningContainers: Type.Optional(Type.Array(Type.String())),
}, Strict);

export const KubernetesWorkload = Type.Object({
  ...PodIdentity, kind: KubernetesKind, generation: Count,
  state: Type.Union([Type.Literal('ready'), Type.Literal('starting'), Type.Literal('degraded'), Type.Literal('stopped'), Type.Literal('stopping')]),
  desired: Count, ready: Count, current: Count, createdAt: MaybeTime,
  reason: MaybeText, restartable: Type.Boolean(), migrationBlock: MaybeText,
  pinnedHostname: MaybeText, managedPin: Type.Boolean(),
}, Strict);

export const KubernetesNode = Type.Object({
  name: KubernetesName, hostname: MaybeText, ready: Type.Boolean(), schedulable: Type.Boolean(),
  pressures: Type.Array(Type.String()), cpu: MaybeText, memory: MaybeText, allocatedPods: MaybeText,
}, Strict);

export const KubernetesOverview = Type.Object({
  status: Availability, observedAt: MaybeTime, environment: Type.String(), operationsEnabled: Type.Boolean(),
  workloads: Type.Array(KubernetesWorkload), nodes: Type.Array(KubernetesNode), pods: Type.Array(KubernetesPod),
}, Strict);
export const KubernetesHistory = Type.Object({ status: Availability, observedAt: MaybeTime, pods: Type.Array(KubernetesPod) }, Strict);

export const KubernetesLogQuery = Type.Object({ ...PodIdentity, container: KubernetesName, previous: Type.Optional(Type.Boolean()) }, Strict);
export const KubernetesLog = Type.Object({ text: Type.String(), observedAt: DateTime }, Strict);
const WorkloadIdentity = { ...PodIdentity, kind: KubernetesKind, generation: Count };
export const KubernetesWorkloadAction = Type.Union([
  Type.Object({ ...WorkloadIdentity, action: Type.Literal('restart') }, Strict),
  Type.Object({ ...WorkloadIdentity, action: Type.Literal('move'), nodeName: KubernetesName }, Strict),
  Type.Object({ ...WorkloadIdentity, action: Type.Literal('unpin') }, Strict),
]);
export const KubernetesCleanup = Type.Object(PodIdentity, Strict);
export const KubernetesActionResult = Type.Object({ accepted: Type.Literal(true) }, Strict);
export const KubernetesTerminalCapabilities = Type.Object({ namespaces: Type.Array(KubernetesNamespace), node01: Type.Optional(Type.Boolean()) }, Strict);
export const Node01TerminalStart = Type.Object({}, Strict);
export const KubernetesTerminalStart = Type.Object({ ...PodIdentity, container: KubernetesName,
  shell: Type.Union([Type.Literal('/bin/sh'), Type.Literal('/bin/bash')]) }, Strict);
export const KubernetesTerminalSession = Type.Object({ id: Type.String({ format: 'uuid' }) }, Strict);
export const KubernetesTerminalInput = Type.Object({
  input: Type.Optional(Type.String({ minLength: 1, maxLength: 8192 })),
  size: Type.Optional(Type.Object({ cols: Type.Integer({ minimum: 1, maximum: 500 }), rows: Type.Integer({ minimum: 1, maximum: 500 }) }, Strict)),
}, Strict);

export type KubernetesNamespace = Static<typeof KubernetesNamespace>;
export type KubernetesKind = Static<typeof KubernetesKind>;
export type KubernetesPod = Static<typeof KubernetesPod>;
export type KubernetesWorkload = Static<typeof KubernetesWorkload>;
export type KubernetesNode = Static<typeof KubernetesNode>;
export type KubernetesOverview = Static<typeof KubernetesOverview>;
export type KubernetesHistory = Static<typeof KubernetesHistory>;
export type KubernetesLogQuery = Static<typeof KubernetesLogQuery>;
export type KubernetesLog = Static<typeof KubernetesLog>;
export type KubernetesWorkloadAction = Static<typeof KubernetesWorkloadAction>;
export type KubernetesCleanup = Static<typeof KubernetesCleanup>;
export type KubernetesActionResult = Static<typeof KubernetesActionResult>;
export type KubernetesTerminalCapabilities = Static<typeof KubernetesTerminalCapabilities>;
export type KubernetesTerminalStart = Static<typeof KubernetesTerminalStart>;
export type KubernetesTerminalSession = Static<typeof KubernetesTerminalSession>;
export type KubernetesTerminalInput = Static<typeof KubernetesTerminalInput>;
