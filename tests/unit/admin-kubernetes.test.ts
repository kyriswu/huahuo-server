import Fastify, { type FastifyError } from 'fastify';
import type pg from 'pg';
import { failure } from '../../src/contracts/envelope.js';
import { describe, expect, it, vi } from 'vitest';
import type { KubernetesTransport } from '../../src/integrations/funasr-compute/kubernetes.js';
import { KubernetesDashboard } from '../../src/modules/admin/kubernetes-dashboard.js';
import { registerKubernetesDashboardRoutes } from '../../src/modules/admin/kubernetes-routes.js';
import { terminalNamespaces } from '../../src/modules/admin/kubernetes-terminal.js';
import { DomainError } from '../../src/modules/identity/store.js';

const namespace = 'ns-applications' as const;
const name = 'huahuo-api';
const workloadIdentity = { namespace, name, uid: 'deployment-uid', generation: 4, kind: 'Deployment' as const };
const podIdentity = { namespace, name: 'huahuo-api-old', uid: 'old-uid' };
const metadata = <T extends object>(name: string, uid: string, extra: T) => ({ namespace, name, uid, creationTimestamp: '2026-12-23T09:00:00Z', resourceVersion: '42', ...extra });
const deployment = {
  metadata: metadata(name, workloadIdentity.uid, { generation: 4 }),
  spec: { replicas: 1, strategy: { type: 'RollingUpdate', rollingUpdate: { maxUnavailable: 0 } },
    template: { spec: { nodeSelector: { 'kubernetes.io/arch': 'arm64' }, containers: [{ name: 'api' }] } } },
  status: { replicas: 1, readyReplicas: 1, availableReplicas: 1, updatedReplicas: 1, observedGeneration: 4 },
};
const evicted = {
  metadata: metadata(podIdentity.name, podIdentity.uid, { ownerReferences: [{ controller: true, kind: 'ReplicaSet', uid: 'rs-uid', name: 'huahuo-api-abc' }] }),
  spec: { nodeName: 'node-a', containers: [{ name: 'api' }] },
  status: { phase: 'Failed', reason: 'Evicted', message: 'DiskPressure' },
};
const running = { ...evicted, metadata: metadata('huahuo-api-new', 'new-uid', { ownerReferences: evicted.metadata.ownerReferences }),
  status: { phase: 'Running', conditions: [{ type: 'Ready', status: 'True' }], containerStatuses: [{ name: 'api', restartCount: 2 }] } };
const node = { metadata: { name: 'node-b', labels: { 'kubernetes.io/hostname': 'node-b-host', 'kubernetes.io/arch': 'arm64' } },
  spec: {}, status: { conditions: [{ type: 'Ready', status: 'True' }], allocatable: { cpu: '4', memory: '8Gi', pods: '48' } } };
const replicaSet = { metadata: metadata('huahuo-api-abc', 'rs-uid', { ownerReferences: [{ controller: true, kind: 'Deployment', name }] }) };
const list = (items: unknown[], continuation?: string) => ({ items, metadata: { ...(continuation ? { continue: continuation } : {}) } });

function cluster() {
  return vi.fn<KubernetesTransport>(async input => {
    const url = new URL(input.path, 'https://cluster.local');
    const path = url.pathname;
    if (path === '/api/v1/nodes') return list([node]);
    if (path.includes('/ns-monitoring/')) return list([]);
    if (path.endsWith('/replicasets')) return list([replicaSet]);
    if (path.endsWith('/deployments')) return list([deployment]);
    if (path.endsWith('/statefulsets') || path.endsWith('/daemonsets')) return list([]);
    if (path.endsWith('/pods')) {
      const selector = url.searchParams.get('fieldSelector');
      if (selector === 'status.phase=Failed') return url.searchParams.has('continue') ? list([]) : list([evicted], 'next');
      if (selector === 'status.phase=Succeeded') return list([]);
      return list([running]);
    }
    if (path.endsWith(`/${name}`) && input.method === 'GET') return deployment;
    if (path.endsWith(`/${podIdentity.name}`) && input.method === 'GET') return evicted;
    if (path.endsWith('/log')) return '2026-12-23T09:00:00Z hello';
    return {};
  });
}

describe('Kubernetes admin dashboard', () => {
  it('lists current Pods separately from paginated terminal records and shares recent reads', async () => {
    const request = cluster();
    const dashboard = new KubernetesDashboard(request, true);
    const [first, second, history] = await Promise.all([dashboard.overview(), dashboard.overview(), dashboard.history()]);
    expect(first).toEqual(second);
    expect(first).toMatchObject({ status: 'available', workloads: [{ name, state: 'ready', desired: 1, ready: 1 }],
      pods: [{ name: running.metadata.name, state: 'ready', owner: 'Deployment/huahuo-api', restarts: 2 }], nodes: [{ name: 'node-b', schedulable: true }] });
    expect(history).toMatchObject({ status: 'available', pods: [{ name: podIdentity.name, state: 'evicted', reason: 'Evicted', message: 'DiskPressure' }] });
    const calls = request.mock.calls.length;
    expect(request.mock.calls.some(([input]) => input.path.includes('continue=next'))).toBe(true);
    await dashboard.overview(); await dashboard.history();
    expect(request).toHaveBeenCalledTimes(calls);
  });

  it('refreshes the current cluster node list and reports its application environment', async () => {
    const request = cluster();
    const fallback = request.getMockImplementation()!;
    let clusterNodes = [node];
    request.mockImplementation(async input => input.path.startsWith('/api/v1/nodes?') ? list(clusterNodes) : fallback(input));
    vi.useFakeTimers();
    try {
      const dashboard = new KubernetesDashboard(request, false, 'test');
      expect(await dashboard.overview()).toMatchObject({ environment: 'test', nodes: [{ name: 'node-b' }] });
      clusterNodes = [...clusterNodes, { ...node, metadata: { ...node.metadata, name: 'node-c' } }];
      await vi.advanceTimersByTimeAsync(5_000);
      const current = await dashboard.overview();
      expect(current.nodes.map(item => item.name)).toEqual(['node-b', 'node-c']);
    } finally { vi.useRealTimers(); }
  });

  it('identifies a live CrashLoopBackOff without confusing it with historical eviction', async () => {
    const request = cluster();
    const fallback = request.getMockImplementation()!;
    request.mockImplementation(async input => {
      if (input.path.includes('ns-applications/pods?') && input.path.includes('status.phase%21%3DFailed')) {
        return list([{ ...running, status: { phase: 'Running', containerStatuses: [{ name: 'api', state: { waiting: { reason: 'CrashLoopBackOff' } } }] } }]);
      }
      return fallback(input);
    });
    expect((await new KubernetesDashboard(request).overview()).pods[0]).toMatchObject({ state: 'failed', reason: 'CrashLoopBackOff' });
  });

  it('returns explicit unavailable and unconfigured states', async () => {
    expect((await new KubernetesDashboard().overview()).status).toBe('unconfigured');
    const dashboard = new KubernetesDashboard(vi.fn().mockRejectedValue(new Error('API offline')));
    expect((await dashboard.overview()).status).toBe('unavailable');
    expect((await dashboard.history()).status).toBe('unavailable');
  });

  it('reads bounded logs for the selected Pod UID and container', async () => {
    const request = cluster();
    const dashboard = new KubernetesDashboard(request, true);
    await expect(dashboard.logs({ ...podIdentity, container: 'api', previous: true })).resolves.toMatchObject({ text: '2026-12-23T09:00:00Z hello' });
    const call = request.mock.calls.at(-1)![0];
    expect(call.responseType).toBe('text');
    const query = new URL(call.path, 'https://cluster.local').searchParams;
    expect(Object.fromEntries(query)).toMatchObject({ tailLines: '300', previous: 'true', limitBytes: '262144' });
    await expect(dashboard.logs({ ...podIdentity, uid: 'replaced', container: 'api' })).rejects.toMatchObject({ code: 'KUBERNETES_OBJECT_CHANGED' });
    await expect(dashboard.logs({ ...podIdentity, container: 'other' })).rejects.toMatchObject({ code: 'KUBERNETES_CONTAINER_INVALID' });
  });

  it('permits terminal access only to a running container in the current Pod identity', async () => {
    const request = cluster();
    const dashboard = new KubernetesDashboard(request);
    const input = { ...podIdentity, shell: '/bin/sh' as const, container: 'api' };
    await expect(dashboard.requireRunningContainer(input)).rejects.toMatchObject({ code: 'KUBERNETES_CONTAINER_NOT_RUNNING' });
    request.mockResolvedValueOnce({ ...evicted,
      spec: { containers: [{ name: 'api' }], initContainers: [{ name: 'preflight' }], ephemeralContainers: [{ name: 'debug' }] },
      status: { phase: 'Running', containerStatuses: [{ name: 'api', state: { running: {} } }],
        initContainerStatuses: [{ name: 'preflight', state: { terminated: {} } }] },
    });
    await expect(dashboard.requireRunningContainer(input)).resolves.toBeUndefined();
    await expect(dashboard.requireRunningContainer({ ...input, uid: 'replaced' })).rejects.toMatchObject({ code: 'KUBERNETES_OBJECT_CHANGED' });
  });

  it('checks both exec permissions independently in the two authorized test namespaces', async () => {
    const request = vi.fn<KubernetesTransport>(async input => {
      const body = input.body as { spec: { resourceAttributes: { namespace: string; verb: string; subresource: string } } };
      expect(input.path).toBe('/apis/authorization.k8s.io/v1/selfsubjectaccessreviews');
      expect(body.spec.resourceAttributes.subresource).toBe('exec');
      return { status: { allowed: body.spec.resourceAttributes.namespace === 'ns-applications' || body.spec.resourceAttributes.verb === 'get' } };
    });
    expect(await terminalNamespaces('production', request)).toEqual([]);
    expect(request).not.toHaveBeenCalled();
    expect(await terminalNamespaces('test', request)).toEqual(['ns-applications']);
    expect(request).toHaveBeenCalledTimes(4);
  });

  it('audits before rolling restart and uses a version precondition', async () => {
    const request = cluster();
    const audit = vi.fn(async () => { expect(request.mock.calls.some(([call]) => call.method === 'PATCH')).toBe(false); });
    const dashboard = new KubernetesDashboard(request, true);
    await dashboard.workloadAction({ ...workloadIdentity, action: 'restart' }, audit);
    expect(request.mock.calls.at(-1)![0]).toMatchObject({ method: 'PATCH', body: { metadata: { resourceVersion: '42' },
      spec: { template: { metadata: { annotations: { 'kubectl.kubernetes.io/restartedAt': expect.any(String) } } } } } });
    expect(audit).toHaveBeenCalledOnce();
    await expect(dashboard.workloadAction({ ...workloadIdentity, generation: 3, action: 'restart' }, audit))
      .rejects.toMatchObject({ code: 'KUBERNETES_OBJECT_CHANGED' });
  });

  it('changes only the hostname selector for a compatible target and rejects an unavailable node', async () => {
    const request = cluster();
    const audit = vi.fn(async () => {});
    const dashboard = new KubernetesDashboard(request, true);
    await dashboard.workloadAction({ ...workloadIdentity, action: 'move', nodeName: 'node-b' }, audit);
    expect(request.mock.calls.at(-1)![0]).toMatchObject({ method: 'PATCH', body: { metadata: { resourceVersion: '42', annotations: { 'huahuo.io/admin-pinned-hostname': 'node-b-host' } },
      spec: { template: { spec: { nodeSelector: { 'kubernetes.io/hostname': 'node-b-host' } } } } } });
    await expect(dashboard.workloadAction({ ...workloadIdentity, action: 'move', nodeName: 'missing' }, audit))
      .rejects.toMatchObject({ code: 'KUBERNETES_NODE_UNAVAILABLE' });
    expect(request.mock.calls.filter(([call]) => call.method === 'PATCH')).toHaveLength(1);
  });

  it('does not migrate a deployment with persistent storage', async () => {
    const request = cluster();
    const fallback = request.getMockImplementation()!;
    request.mockImplementation(async input => input.path.endsWith('/deployments/huahuo-api') ? { ...deployment,
      spec: { ...deployment.spec, template: { spec: { ...deployment.spec.template.spec, volumes: [{ persistentVolumeClaim: { claimName: 'data' } }] } } } } : fallback(input));
    await expect(new KubernetesDashboard(request, true).workloadAction({ ...workloadIdentity, action: 'move', nodeName: 'node-b' }, vi.fn()))
      .rejects.toMatchObject({ code: 'KUBERNETES_MIGRATION_UNAVAILABLE' });
    expect(request.mock.calls.some(([call]) => call.method === 'PATCH')).toBe(false);
  });

  it('only removes terminal Evicted records with UID and resource version preconditions', async () => {
    const request = cluster();
    const audit = vi.fn(async () => {});
    const dashboard = new KubernetesDashboard(request, true);
    await dashboard.cleanup(podIdentity, audit);
    expect(audit).toHaveBeenCalledWith(expect.stringContaining('DiskPressure'));
    expect(request.mock.calls.at(-1)![0]).toMatchObject({ method: 'DELETE', body: { preconditions: { uid: podIdentity.uid, resourceVersion: '42' } } });
    request.mockResolvedValueOnce({ ...evicted, status: { phase: 'Running', reason: 'Evicted' } });
    await expect(dashboard.cleanup(podIdentity, audit)).rejects.toMatchObject({ code: 'KUBERNETES_POD_NOT_EVICTED' });
    expect(request.mock.calls.filter(([call]) => call.method === 'DELETE')).toHaveLength(1);
  });

  it('requires superadmin and CSRF before invoking mutations and rejects foreign namespaces', async () => {
    const app = Fastify({ ajv: { customOptions: { removeAdditional: false } } });
    app.setErrorHandler<FastifyError>((error, req, reply) => reply.code(error.statusCode ?? 500).send(failure(
      error instanceof DomainError ? error.code : 'INVALID_REQUEST', error.message, req.id)));
    const request = cluster();
    const dashboard = new KubernetesDashboard(request);
    registerKubernetesDashboardRoutes(app, {
      auth: async req => { if (!req.headers.authorization) throw new DomainError(401, 'ADMIN_UNAUTHORIZED'); },
      csrf: async req => { if (req.headers['x-csrf-token'] !== 'valid') throw new DomainError(403, 'CSRF_INVALID'); },
      scope: req => ({ adminId: 'admin', sessionId: 'session', username: 'test', role: req.headers.authorization === 'superadmin' ? 'superadmin' : 'operator' }),
    }, {} as pg.Pool, 'test', dashboard);
    const prefix = '/admin/api/v1/kubernetes';
    try {
      expect((await app.inject(`${prefix}/overview`)).statusCode).toBe(401);
      expect((await app.inject({ url: `${prefix}/overview`, headers: { authorization: 'operator' } })).statusCode).toBe(403);
      expect((await app.inject({ url: `${prefix}/workload-action`, method: 'POST', headers: { authorization: 'superadmin' }, payload: { ...workloadIdentity, action: 'restart' } })).statusCode).toBe(403);
      expect((await app.inject({ url: `${prefix}/workload-action`, method: 'POST', headers: { authorization: 'superadmin', 'x-csrf-token': 'valid' }, payload: { ...workloadIdentity, namespace: 'kube-system', action: 'restart' } })).statusCode).toBe(400);
      expect((await app.inject({ url: `${prefix}/workload-action`, method: 'POST', headers: { authorization: 'superadmin', 'x-csrf-token': 'valid' }, payload: { ...workloadIdentity, action: 'restart' } })).statusCode).toBe(403);
      const payload = { ...podIdentity, container: 'api', shell: '/bin/sh' };
      expect((await app.inject({ url: `${prefix}/terminal`, method: 'POST', headers: { authorization: 'operator', 'x-csrf-token': 'valid' }, payload })).statusCode).toBe(403);
      expect((await app.inject({ url: `${prefix}/terminal`, method: 'POST', headers: { authorization: 'superadmin' }, payload })).statusCode).toBe(403);
      expect((await app.inject({ url: `${prefix}/terminal`, method: 'POST', headers: { authorization: 'superadmin', 'x-csrf-token': 'valid' }, payload: { ...payload, namespace: 'kube-system' } })).statusCode).toBe(400);
      expect((await app.inject({ url: `${prefix}/terminal/node01`, method: 'POST', headers: { authorization: 'operator', 'x-csrf-token': 'valid' }, payload: {} })).statusCode).toBe(403);
      expect((await app.inject({ url: `${prefix}/terminal/node01`, method: 'POST', headers: { authorization: 'superadmin' }, payload: {} })).statusCode).toBe(403);
      expect((await app.inject({ url: `${prefix}/terminal/node01`, method: 'POST', headers: { authorization: 'superadmin', 'x-csrf-token': 'valid' }, payload: { instanceId: 'other' } })).statusCode).toBe(400);
      expect((await app.inject({ url: `${prefix}/terminal/node01`, method: 'POST', headers: { authorization: 'superadmin', 'x-csrf-token': 'valid' }, payload: {} })).statusCode).toBe(403);
      expect(request).not.toHaveBeenCalled();
      expect((await app.inject({ url: `${prefix}/overview`, headers: { authorization: 'superadmin' } })).statusCode).toBe(200);
    } finally { await app.close(); }
  });
});
