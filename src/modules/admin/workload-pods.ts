import { existsSync } from 'node:fs';
import { isIP } from 'node:net';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { WorkloadPodHistoryList, WorkloadPodList, type WorkloadPod } from '../../contracts/workload-pods.js';
import { ErrorSchema, success } from '../../contracts/envelope.js';
import { createKubernetesTransport, type KubernetesTransport } from '../../integrations/funasr-compute/kubernetes.js';
import { Envelope } from '../identity/schemas.js';
import type { AdminRouteGuard } from './routes.js';
import { listWorkloadPodHistory, recordWorkloadPods } from './workload-pod-history.js';

const credentials = '/var/run/secrets/huahuo-document-pods';
const namespace = 'ns-applications';
const workloadLabel = 'app.kubernetes.io/name';
const podLimit = 50;
const usagePath = `/apis/metrics.k8s.io/v1beta1/namespaces/${namespace}/pods`;
const workloads = {
  'document-parser/pods': { labels: ['docling-cpu', 'docling-cpu-elastic', 'docling-cpu-worker'], container: 'docling' },
  'asr/cpu-pods': { labels: ['funasr-cpu'], container: 'funasr' },
} as const;
type Workload = (typeof workloads)[keyof typeof workloads];

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function objects(value: unknown) {
  return Array.isArray(value) ? value.map(object) : [];
}

function timestamp(value: unknown) {
  const ms = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

const quantityScales: Record<string, number> = {
  n: 1e-9, u: 1e-6, m: 1e-3, '': 1, k: 1e3, M: 1e6, G: 1e9, T: 1e12, P: 1e15, E: 1e18,
  Ki: 2 ** 10, Mi: 2 ** 20, Gi: 2 ** 30, Ti: 2 ** 40, Pi: 2 ** 50, Ei: 2 ** 60,
};

function quantity(value: unknown) {
  if (typeof value !== 'string') return null;
  const parts = /^(\d+(?:\.\d+)?)([numkMGTPE]|[KMGTPE]i|[eE][+-]?\d+)?$/u.exec(value);
  if (!parts) return null;
  const unit = parts[2] ?? '';
  const scale = quantityScales[unit] ?? 10 ** Number(unit.slice(1));
  const result = Number(parts[1]) * scale;
  return Number.isFinite(result) ? result : null;
}

function dnsName(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 253 && /^[a-z0-9][a-z0-9.-]*$/u.test(value);
}

function podSnapshot(value: unknown, workload: Workload): WorkloadPod | null {
  const raw = object(value);
  const metadata = object(raw.metadata);
  const { name } = metadata;
  const label = object(metadata.labels)[workloadLabel];
  if (!dnsName(name) || !workload.labels.some(expected => label === expected)) return null;

  const spec = object(raw.spec);
  const poolId = object(spec.nodeSelector)['alibabacloud.com/nodepool-id'];
  const status = object(raw.status);
  const conditions = objects(status.conditions);
  const scheduled = conditions.find(condition => condition.type === 'PodScheduled');
  const ready = conditions.find(condition => condition.type === 'Ready');
  const containerStatus = objects(status.containerStatuses).find(container => container.name === workload.container);
  const containerState = object(containerStatus?.state);
  let state: WorkloadPod['state'];
  if (status.phase === 'Failed') state = 'failed';
  else if (status.phase === 'Succeeded') state = 'completed';
  else if (metadata.deletionTimestamp) state = 'terminating';
  else if (ready?.status === 'True') state = 'ready';
  else if (scheduled?.status === 'True') state = 'starting';
  else if (status.phase === 'Pending') state = 'pending';
  else state = 'unknown';

  const statusReason = status.reason ?? (state === 'pending' ? scheduled?.reason
    : object(containerState.waiting).reason ?? object(containerState.terminated).reason);
  const resources = object(objects(spec.containers).find(container => container.name === workload.container)?.resources);
  const requests = object(resources.requests);
  const limits = object(resources.limits);
  return {
    name, state, nodeName: dnsName(spec.nodeName) ? spec.nodeName : null,
    poolId: typeof poolId === 'string' && /^np[a-z0-9]{8,62}$/u.test(poolId) ? poolId : null,
    reason: state !== 'ready' && typeof statusReason === 'string' && /^[A-Za-z0-9_-]{1,80}$/u.test(statusReason)
      ? statusReason : null,
    createdAt: timestamp(metadata.creationTimestamp),
    scheduledAt: scheduled?.status === 'True' ? timestamp(scheduled.lastTransitionTime) : null,
    readyAt: ready?.status === 'True' ? timestamp(ready.lastTransitionTime) : null,
    cpu: { requested: quantity(requests.cpu), limit: quantity(limits.cpu), used: null },
    memory: { requested: quantity(requests.memory), limit: quantity(limits.memory), used: null },
    gpu: (quantity(requests['nvidia.com/gpu'] ?? limits['nvidia.com/gpu']) ?? 0) > 0,
  };
}

async function readWorkloadPage(request: KubernetesTransport, workload: Workload, continuation?: string) {
  const podQuery = new URLSearchParams({ labelSelector: `${workloadLabel} in (${workload.labels.join(',')})`, limit: String(podLimit) });
  if (continuation) podQuery.set('continue', continuation);
  const result = object(await request({ method: 'GET', path: `/api/v1/namespaces/${namespace}/pods?${podQuery}` }));
  if (!Array.isArray(result.items)) throw new Error('WORKLOAD_POD_LIST_INVALID');
  const next = object(result.metadata).continue;
  const pods = result.items.flatMap(item => {
    const snapshot = podSnapshot(item, workload);
    const uid = object(object(item).metadata).uid;
    return snapshot ? [{ snapshot, uid: typeof uid === 'string' && uid ? uid : null }] : [];
  });
  return { pods, next: typeof next === 'string' && next ? next : undefined };
}

export async function collectWorkloadPodHistory(app: FastifyInstance, pool: pg.Pool, request: KubernetesTransport) {
  await Promise.all(Object.entries(workloads).map(async ([path, workload]) => {
    try {
      const observedAt = new Date();
      const pods: Array<{ uid: string; snapshot: WorkloadPod }> = [];
      let complete = true;
      let continuation: string | undefined;
      const seen = new Set<string>();
      do {
        const page = await readWorkloadPage(request, workload, continuation);
        for (const { uid, snapshot } of page.pods) {
          if (uid) pods.push({ uid, snapshot });
          else complete = false;
        }
        continuation = page.next;
        if (continuation) {
          if (seen.has(continuation)) throw new Error('WORKLOAD_POD_LIST_INVALID');
          seen.add(continuation);
        }
      } while (continuation);
      await recordWorkloadPods(pool, path, pods, observedAt, complete);
    } catch (error) {
      app.log.warn({ err: error, workload: path }, 'Workload Pod history collection failed');
    }
  }));
}

async function listWorkloadPods(request: KubernetesTransport, workload: Workload): Promise<WorkloadPod[]> {
  const { pods: listed } = await readWorkloadPage(request, workload);
  const pods = listed.slice(0, podLimit).map(({ snapshot }) => snapshot);
  pods.sort((left, right) => left.name.localeCompare(right.name));
  await Promise.all(pods.map(async pod => {
    if (pod.state !== 'ready' && pod.state !== 'starting') return;
    try {
      const metrics = object(await request({ method: 'GET', path: `${usagePath}/${encodeURIComponent(pod.name)}` }));
      const sampledAt = Date.parse(timestamp(metrics.timestamp) ?? '');
      if (!(sampledAt >= Math.max(Date.now() - 120_000, Date.parse(pod.createdAt ?? '1970-01-01')))) return;
      const usage = object(objects(metrics.containers).find(container => container.name === workload.container)?.usage);
      pod.cpu.used = quantity(usage.cpu);
      pod.memory.used = quantity(usage.memory);
    } catch {
      // A Pod can have no usage sample yet, including when the Metrics API is unavailable.
    }
  }));
  return pods;
}

export async function readCurrentPodUsage(request: KubernetesTransport, podName: string) {
  const metrics = object(await request({ method: 'GET', path: `${usagePath}/${encodeURIComponent(podName)}` }));
  const at = timestamp(metrics.timestamp);
  if (!at || Date.parse(at) < Date.now() - 120_000) return;
  const usage = objects(metrics.containers).map(container => object(container.usage));
  if (!usage.length) return;
  const samples = usage.map(item => ({ cpu: quantity(item.cpu), memory: quantity(item.memory) }));
  if (samples.some(item => item.cpu === null || item.memory === null)) return;
  return { at, cpu: samples.reduce((total, item) => total + item.cpu!, 0),
    memory: samples.reduce((total, item) => total + item.memory!, 0) };
}

export async function readCurrentNodeUsage(request: KubernetesTransport) {
  const result = object(await request({ method: 'GET', path: '/apis/metrics.k8s.io/v1beta1/nodes' }));
  return objects(result.items).flatMap(item => {
    const name = object(item.metadata).name, at = timestamp(item.timestamp);
    const usage = object(item.usage), cpu = quantity(usage.cpu), memory = quantity(usage.memory);
    return dnsName(name) && at && Date.parse(at) >= Date.now() - 120_000 && cpu !== null && memory !== null
      ? [{ name, at, cpu, memory }] : [];
  });
}

export function adminKubernetesConnection() {
  const host = process.env.KUBERNETES_SERVICE_HOST;
  const port = process.env.KUBERNETES_SERVICE_PORT_HTTPS ?? '443';
  const tokenFile = `${credentials}/token`;
  if (!host || !existsSync(tokenFile)) return;
  const ip = isIP(host);
  if (!ip || !/^\d{1,5}$/u.test(port) || Number(port) < 1 || Number(port) > 65535) return;
  return {
    apiUrl: `https://${ip === 6 ? '[' + host + ']' : host}:${port}`,
    tokenFile, caFile: `${credentials}/ca.crt`, requestTimeoutMs: 2500,
  };
}

export function createAdminKubernetesTransport() {
  const connection = adminKubernetesConnection();
  return connection && createKubernetesTransport(connection);
}

export function registerWorkloadPodAdminRoutes(
  app: FastifyInstance, auth: AdminRouteGuard['auth'], transport = createAdminKubernetesTransport(), pool?: pg.Pool,
) {
  if (transport && pool) {
    let timer: ReturnType<typeof setInterval> | undefined;
    let running: Promise<void> | undefined;
    const collect = () => {
      running ??= collectWorkloadPodHistory(app, pool, transport).finally(() => { running = undefined; });
    };
    app.addHook('onReady', async () => {
      collect();
      timer = setInterval(collect, 30_000).unref();
    });
    app.addHook('preClose', async () => {
      clearInterval(timer);
      await running;
    });
  }
  for (const [path, workload] of Object.entries(workloads)) {
    if (pool) app.get(`/admin/api/v1/${path}/history`, {
      preHandler: auth,
      schema: { response: { 200: Envelope(WorkloadPodHistoryList), 401: ErrorSchema, 403: ErrorSchema } },
    }, async (req, reply) => {
      reply.header('Cache-Control', 'no-store');
      return success(await listWorkloadPodHistory(pool, path), req.id);
    });
    app.get(`/admin/api/v1/${path}`, {
      preHandler: auth,
      schema: { response: { 200: Envelope(WorkloadPodList), 401: ErrorSchema, 403: ErrorSchema } },
    }, async (req, reply) => {
      reply.header('Cache-Control', 'no-store');
      if (!transport) return success<WorkloadPodList>({ status: 'unconfigured', items: [] }, req.id);
      try {
        const items = await listWorkloadPods(transport, workload);
        return success<WorkloadPodList>({ status: 'available', items }, req.id);
      } catch {
        return success<WorkloadPodList>({ status: 'unavailable', items: [] }, req.id);
      }
    });
  }
}
