import type {
  KubernetesCleanup, KubernetesHistory, KubernetesKind, KubernetesLog, KubernetesLogQuery, KubernetesNamespace,
  KubernetesNode, KubernetesOverview, KubernetesPod, KubernetesWorkload, KubernetesWorkloadAction, KubernetesTerminalStart,
} from '../../contracts/admin-kubernetes.js';
import { type KubernetesTransport } from '../../integrations/funasr-compute/kubernetes.js';
import { DomainError } from '../identity/store.js';

const namespaces: KubernetesNamespace[] = ['ns-applications', 'ns-monitoring'];
const workloadResources: Record<KubernetesKind, string> = {
  Deployment: 'deployments', StatefulSet: 'statefulsets', DaemonSet: 'daemonsets',
};
const hostnameLabel = 'kubernetes.io/hostname';
const pinAnnotation = 'huahuo.io/admin-pinned-hostname';
const pageSize = 100;
const maxPages = 100;

type KubeObject = Record<string, unknown>;
const object = (value: unknown): KubeObject => value && typeof value === 'object' && !Array.isArray(value) ? value as KubeObject : {};
const objects = (value: unknown) => Array.isArray(value) ? value.map(object) : [];
const string = (value: unknown): string | null => typeof value === 'string' && value ? value : null;
const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
const timestamp = (value: unknown) => {
  const ms = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
};
function requiredString(value: unknown): string {
  const result = string(value);
  if (!result) throw new Error('KUBERNETES_INVALID_OBJECT');
  return result;
}
function identity(raw: KubeObject, namespace: KubernetesNamespace) {
  const metadata = object(raw.metadata);
  if (metadata.namespace !== namespace) throw new Error('KUBERNETES_INVALID_NAMESPACE');
  return { namespace, name: requiredString(metadata.name), uid: requiredString(metadata.uid) };
}
const owner = (raw: KubeObject) => objects(object(raw.metadata).ownerReferences).find(reference => reference.controller === true);
const podPath = (namespace: KubernetesNamespace, name?: string) => `/api/v1/namespaces/${namespace}/pods${name ? '/' + encodeURIComponent(name) : ''}`;
const workloadPath = (namespace: KubernetesNamespace, resource: string, name?: string) =>
  `/apis/apps/v1/namespaces/${namespace}/${resource}${name ? '/' + encodeURIComponent(name) : ''}`;

function summarizePod(raw: KubeObject, namespace: KubernetesNamespace, replicaSetOwners: Map<string, string>): KubernetesPod {
  const metadata = object(raw.metadata), spec = object(raw.spec), status = object(raw.status);
  const current = objects(status.containerStatuses), init = objects(status.initContainerStatuses), ephemeral = objects(status.ephemeralContainerStatuses);
  const conditions = objects(status.conditions);
  const scheduled = conditions.find(condition => condition.type === 'PodScheduled');
  const ready = conditions.find(condition => condition.type === 'Ready');
  const containerIssue = [...init, ...current].map(container => {
    const state = object(container.state);
    return object(state.waiting).reason ? object(state.waiting) : object(state.terminated);
  }).find(issue => typeof issue.reason === 'string' && !['Completed', 'ContainerCreating', 'PodInitializing'].includes(issue.reason));
  let state: KubernetesPod['state'];
  if (status.phase === 'Failed') state = status.reason === 'Evicted' ? 'evicted' : 'failed';
  else if (status.phase === 'Succeeded') state = 'completed';
  else if (metadata.deletionTimestamp) state = 'terminating';
  else if (status.phase === 'Running' && ready?.status === 'True') state = 'ready';
  else if (containerIssue && ['CrashLoopBackOff', 'ImagePullBackOff', 'ErrImagePull', 'CreateContainerConfigError', 'CreateContainerError', 'RunContainerError', 'OOMKilled', 'Error'].includes(String(containerIssue.reason))) state = 'failed';
  else if (status.phase === 'Pending' && scheduled?.status !== 'True') state = 'pending';
  else if (status.phase === 'Running' || status.phase === 'Pending') state = 'starting';
  else state = 'unknown';
  const controllingOwner = owner(raw);
  const ownerName = string(controllingOwner?.name);
  const ownerUid = string(controllingOwner?.uid);
  const workload = controllingOwner?.kind === 'ReplicaSet' && ownerUid ? replicaSetOwners.get(ownerUid) : undefined;
  return {
    ...identity(raw, namespace), state, nodeName: string(spec.nodeName),
    owner: workload ?? (ownerName ? `${controllingOwner?.kind ?? 'Workload'}/${ownerName}` : null),
    reason: string(status.reason) ?? string(containerIssue?.reason) ?? (state === 'pending' ? string(scheduled?.reason) : null),
    message: (string(status.message) ?? string(containerIssue?.message) ?? (state === 'pending' ? string(scheduled?.message) : null))?.slice(0, 800) ?? null,
    createdAt: timestamp(metadata.creationTimestamp), restarts: [...init, ...current].reduce((sum, container) => sum + count(container.restartCount), 0),
    containers: [...objects(spec.containers), ...objects(spec.initContainers), ...objects(spec.ephemeralContainers)].flatMap(container => string(container.name) ?? []),
    runningContainers: metadata.deletionTimestamp || ['Failed', 'Succeeded'].includes(String(status.phase)) ? []
      : [...current, ...init, ...ephemeral].filter(container => object(container.state).running).flatMap(container => string(container.name) ?? []),
  };
}

function canRestart(raw: KubeObject, kind: KubernetesKind, desired: number) {
  const spec = object(raw.spec);
  const strategy = object(kind === 'Deployment' ? spec.strategy : spec.updateStrategy);
  if (desired === 0 || object(raw.metadata).deletionTimestamp || spec.paused || strategy.type === 'OnDelete') return false;
  return kind !== 'StatefulSet' || count(object(strategy.rollingUpdate).partition) === 0;
}

function migrationBlock(raw: KubeObject, kind: KubernetesKind, desired: number): string | null {
  if (kind !== 'Deployment') return '仅支持无状态 Deployment 迁移';
  if (!canRestart(raw, kind, desired) || desired !== 1) return '仅支持运行中的单副本工作负载';
  const spec = object(raw.spec), strategy = object(spec.strategy), template = object(object(spec.template).spec);
  const unavailable = object(strategy.rollingUpdate).maxUnavailable;
  if (strategy.type === 'Recreate' || (typeof unavailable === 'number' && unavailable >= 1)
      || (typeof unavailable === 'string' && /^\d+%$/u.test(unavailable) && parseInt(unavailable) >= 100)) return '此工作负载的更新策略可能先停止现有实例';
  if (template.nodeName || objects(template.volumes).some(volume => volume.persistentVolumeClaim || volume.hostPath || volume.ephemeral)) return '工作负载使用固定节点或卷，需要单独确认存储及调度约束';
  const pinned = string(object(template.nodeSelector)[hostnameLabel]);
  if (pinned && object(object(raw.metadata).annotations)[pinAnnotation] !== pinned) return '发布清单已有固定节点约束';
  return null;
}

function summarizeWorkload(raw: KubeObject, namespace: KubernetesNamespace, kind: KubernetesKind): KubernetesWorkload {
  const metadata = object(raw.metadata), spec = object(raw.spec), status = object(raw.status);
  const desired = kind === 'DaemonSet' ? count(status.desiredNumberScheduled) : count(spec.replicas ?? 1);
  const current = kind === 'DaemonSet' ? count(status.currentNumberScheduled) : count(status.replicas);
  const ready = count(kind === 'DaemonSet' ? status.numberReady : status.readyReplicas);
  const available = count(kind === 'DaemonSet' ? status.numberAvailable : status.availableReplicas ?? status.readyReplicas);
  const updated = count(kind === 'DaemonSet' ? status.updatedNumberScheduled : status.updatedReplicas);
  const generation = count(metadata.generation);
  const conditions = objects(status.conditions);
  const problem = conditions.find(condition => condition.type === 'ReplicaFailure' && condition.status === 'True'
    || condition.type === 'Progressing' && condition.status === 'False');
  let state: KubernetesWorkload['state'];
  if (desired === 0) state = current > 0 ? 'stopping' : 'stopped';
  else if (problem) state = 'degraded';
  else if (available >= desired && ready >= desired && updated >= desired && current === desired && count(status.observedGeneration) >= generation) state = 'ready';
  else if (count(status.observedGeneration) >= generation && ready < desired && kind !== 'Deployment') state = 'degraded';
  else state = 'starting';
  const pinnedHostname = string(object(object(object(spec.template).spec).nodeSelector)[hostnameLabel]);
  return {
    ...identity(raw, namespace), kind, generation, state, desired, ready, current,
    createdAt: timestamp(metadata.creationTimestamp), reason: string(problem?.reason), restartable: canRestart(raw, kind, desired),
    migrationBlock: migrationBlock(raw, kind, desired), pinnedHostname,
    managedPin: Boolean(pinnedHostname && object(metadata.annotations)[pinAnnotation] === pinnedHostname),
  };
}

function summarizeNode(raw: KubeObject): KubernetesNode {
  const metadata = object(raw.metadata), status = object(raw.status), allocatable = object(status.allocatable);
  const conditions = objects(status.conditions);
  const ready = conditions.some(condition => condition.type === 'Ready' && condition.status === 'True');
  const pressures = conditions.filter(condition => ['DiskPressure', 'MemoryPressure', 'PIDPressure', 'NetworkUnavailable'].includes(String(condition.type))
    && condition.status === 'True').map(condition => requiredString(condition.type));
  return { name: requiredString(metadata.name), hostname: string(object(metadata.labels)[hostnameLabel]), ready,
    schedulable: ready && !object(raw.spec).unschedulable && pressures.length === 0,
    pressures, cpu: string(allocatable.cpu), memory: string(allocatable.memory), allocatedPods: string(allocatable.pods) };
}

// The visible page shares one short-lived snapshot across all admins. No browser means no polling.
class SnapshotCache<T> {
  private value?: { data: T; expiresAt: number };
  private loading?: Promise<T>;
  private version = 0;
  constructor(private readonly ttl: number, private readonly load: () => Promise<T>) {}
  read(): Promise<T> {
    if (this.value && this.value.expiresAt > Date.now()) return Promise.resolve(this.value.data);
    if (this.loading) return this.loading;
    const version = this.version;
    const pending = this.load().then(data => {
      if (version === this.version) this.value = { data, expiresAt: Date.now() + this.ttl };
      return data;
    }).finally(() => { if (this.loading === pending) this.loading = undefined; });
    return this.loading = pending;
  }
  invalidate() { this.version++; this.value = undefined; this.loading = undefined; }
}

export class KubernetesDashboard {
  private readonly live = new SnapshotCache(4_000, () => this.loadOverview());
  private readonly terminal = new SnapshotCache(50_000, () => this.loadHistory());
  constructor(private readonly request?: KubernetesTransport, readonly operationsEnabled = false, private readonly environment = 'development') {}

  private async list(path: string, fieldSelector?: string): Promise<KubeObject[]> {
    const items: KubeObject[] = [];
    const seen = new Set<string>();
    let next: string | null = null;
    for (let page = 0; page < maxPages; page++) {
      const query = new URLSearchParams({ limit: String(pageSize) });
      if (next) query.set('continue', next);
      if (fieldSelector) query.set('fieldSelector', fieldSelector);
      const response = object(await this.call({ method: 'GET', path: `${path}?${query}` }));
      if (!Array.isArray(response.items)) throw new Error('KUBERNETES_LIST_INVALID');
      items.push(...response.items.map(object));
      next = string(object(response.metadata).continue);
      if (!next) return items;
      if (seen.has(next)) break;
      seen.add(next);
    }
    throw new Error('KUBERNETES_LIST_LIMIT');
  }

  private call(input: Parameters<KubernetesTransport>[0]) {
    if (!this.request) throw new DomainError(503, 'KUBERNETES_UNCONFIGURED');
    return this.request(input);
  }

  private async replicaSetOwners(namespace: KubernetesNamespace) {
    const sets = await this.list(workloadPath(namespace, 'replicasets'));
    return new Map(sets.flatMap(set => {
      const reference = owner(set), uid = string(object(set.metadata).uid), name = string(reference?.name);
      return uid && name && reference?.kind === 'Deployment' ? [[uid, `Deployment/${name}`] as const] : [];
    }));
  }

  private async loadOverview(): Promise<KubernetesOverview> {
    const [nodes, ...groups] = await Promise.all([
      this.list('/api/v1/nodes'),
      ...namespaces.map(async namespace => {
        const [pods, owners, workloads] = await Promise.all([
          this.list(podPath(namespace), 'status.phase!=Failed,status.phase!=Succeeded'),
          this.replicaSetOwners(namespace),
          Promise.all((Object.keys(workloadResources) as KubernetesKind[]).map(async kind =>
            (await this.list(workloadPath(namespace, workloadResources[kind]))).map(raw => summarizeWorkload(raw, namespace, kind)))),
        ]);
        return { pods: pods.map(pod => summarizePod(pod, namespace, owners)), workloads: workloads.flat() };
      }),
    ]);
    return { status: 'available', observedAt: new Date().toISOString(), environment: this.environment, operationsEnabled: this.operationsEnabled, nodes: nodes.map(summarizeNode),
      pods: groups.flatMap(group => group.pods), workloads: groups.flatMap(group => group.workloads) };
  }

  private async loadHistory(): Promise<KubernetesHistory> {
    const pods = await Promise.all(namespaces.map(async namespace => {
      const [failed, completed, owners] = await Promise.all([
        this.list(podPath(namespace), 'status.phase=Failed'), this.list(podPath(namespace), 'status.phase=Succeeded'),
        this.replicaSetOwners(namespace),
      ]);
      return [...failed, ...completed].map(pod => summarizePod(pod, namespace, owners));
    }));
    const items = pods.flat().sort((left, right) => (right.createdAt ?? '').localeCompare(left.createdAt ?? '') || left.name.localeCompare(right.name));
    return { status: 'available', observedAt: new Date().toISOString(), pods: items };
  }

  async overview(): Promise<KubernetesOverview> {
    try { if (this.request) return await this.live.read(); } catch { /* expose connection state, not raw cluster errors */ }
    return { status: this.request ? 'unavailable' : 'unconfigured', observedAt: null, environment: this.environment, operationsEnabled: false, workloads: [], pods: [], nodes: [] };
  }
  async history(): Promise<KubernetesHistory> {
    try { if (this.request) return await this.terminal.read(); } catch { /* expose connection state, not raw cluster errors */ }
    return { status: this.request ? 'unavailable' : 'unconfigured', observedAt: null, pods: [] };
  }

  private async readPod(input: KubernetesCleanup) {
    const raw = object(await this.call({ method: 'GET', path: podPath(input.namespace, input.name) }));
    if (identity(raw, input.namespace).uid !== input.uid) throw new DomainError(409, 'KUBERNETES_OBJECT_CHANGED');
    return raw;
  }

  async logs(input: KubernetesLogQuery): Promise<KubernetesLog> {
    const pod = await this.readPod(input);
    const spec = object(pod.spec);
    if (![...objects(spec.containers), ...objects(spec.initContainers), ...objects(spec.ephemeralContainers)].some(container => container.name === input.container)) {
      throw new DomainError(400, 'KUBERNETES_CONTAINER_INVALID');
    }
    const query = new URLSearchParams({ container: input.container, previous: String(input.previous ?? false),
      tailLines: '300', limitBytes: '262144', timestamps: 'true' });
    const text = await this.call({ method: 'GET', path: `${podPath(input.namespace, input.name)}/log?${query}`, responseType: 'text' });
    if (typeof text !== 'string') throw new Error('KUBERNETES_LOG_INVALID');
    return { text, observedAt: new Date().toISOString() };
  }

  async requireRunningContainer(input: KubernetesTerminalStart) {
    const pod = summarizePod(await this.readPod(input), input.namespace, new Map());
    if (!pod.runningContainers?.includes(input.container)) throw new DomainError(409, 'KUBERNETES_CONTAINER_NOT_RUNNING');
  }

  async cleanup(input: KubernetesCleanup, audit: (detail: string) => Promise<void>) {
    if (!this.operationsEnabled) throw new DomainError(403, 'KUBERNETES_OPERATIONS_DISABLED');
    const pod = await this.readPod(input);
    const status = object(pod.status);
    if (status.phase !== 'Failed' || status.reason !== 'Evicted' || object(pod.metadata).deletionTimestamp) {
      throw new DomainError(409, 'KUBERNETES_POD_NOT_EVICTED');
    }
    await audit(JSON.stringify({ reason: status.reason, message: string(status.message)?.slice(0, 800),
      node: string(object(pod.spec).nodeName), createdAt: timestamp(object(pod.metadata).creationTimestamp) }));
    await this.call({ method: 'DELETE', path: podPath(input.namespace, input.name), body: {
      apiVersion: 'v1', kind: 'DeleteOptions', preconditions: { uid: input.uid, resourceVersion: requiredString(object(pod.metadata).resourceVersion) },
    } });
    this.terminal.invalidate();
  }

  async workloadAction(input: KubernetesWorkloadAction, audit: (detail: string) => Promise<void>) {
    if (!this.operationsEnabled) throw new DomainError(403, 'KUBERNETES_OPERATIONS_DISABLED');
    const path = workloadPath(input.namespace, workloadResources[input.kind], input.name);
    const raw = object(await this.call({ method: 'GET', path }));
    const workload = summarizeWorkload(raw, input.namespace, input.kind);
    if (workload.uid !== input.uid || workload.generation !== input.generation) throw new DomainError(409, 'KUBERNETES_OBJECT_CHANGED');
    const metadata = { resourceVersion: requiredString(object(raw.metadata).resourceVersion) } as Record<string, unknown>;
    const template: KubeObject = {};
    if (input.action === 'restart') {
      if (!workload.restartable) throw new DomainError(409, 'KUBERNETES_RESTART_UNAVAILABLE');
      template.metadata = { annotations: { 'kubectl.kubernetes.io/restartedAt': new Date().toISOString() } };
    } else {
      if (input.kind !== 'Deployment' || object(raw.metadata).deletionTimestamp) throw new DomainError(409, 'KUBERNETES_MIGRATION_UNAVAILABLE');
      let hostname: string | null = null;
      if (input.action === 'move') {
        if (workload.migrationBlock) throw new DomainError(409, 'KUBERNETES_MIGRATION_UNAVAILABLE');
        const nodes = await this.list('/api/v1/nodes');
        const node = nodes.find(candidate => object(candidate.metadata).name === input.nodeName);
        const nodeState = node && summarizeNode(node);
        const templateSpec = object(object(object(raw.spec).template).spec);
        if (!node || !nodeState?.schedulable || !nodeState.hostname || !compatibleNode(node, templateSpec)
            || nodes.filter(candidate => object(object(candidate.metadata).labels)[hostnameLabel] === nodeState.hostname).length !== 1) {
          throw new DomainError(409, 'KUBERNETES_NODE_UNAVAILABLE');
        }
        hostname = nodeState.hostname;
      } else if (!workload.managedPin) throw new DomainError(409, 'KUBERNETES_MIGRATION_UNAVAILABLE');
      metadata.annotations = { [pinAnnotation]: hostname };
      template.spec = { nodeSelector: { [hostnameLabel]: hostname } };
    }
    await audit(JSON.stringify({ action: input.action, kind: input.kind, generation: input.generation,
      ...(input.action === 'move' ? { node: input.nodeName } : {}) }));
    await this.call({ method: 'PATCH', path, body: { metadata, spec: { template } } });
    this.live.invalidate();
  }
}

function compatibleNode(node: KubeObject, template: KubeObject) {
  const labels = object(object(node.metadata).labels);
  if (Object.entries(object(template.nodeSelector)).some(([key, value]) => key !== hostnameLabel && labels[key] !== value)) return false;
  return objects(object(node.spec).taints).filter(taint => ['NoSchedule', 'NoExecute'].includes(String(taint.effect))).every(taint =>
    objects(template.tolerations).some(toleration => (!toleration.effect || toleration.effect === taint.effect)
      && (toleration.operator === 'Exists' ? (!toleration.key || toleration.key === taint.key)
        : toleration.key === taint.key && (toleration.value ?? '') === (taint.value ?? ''))));
}
