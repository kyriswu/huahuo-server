import Fastify, { type FastifyError } from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { failure } from '../../src/contracts/envelope.js';
import type { KubernetesTransport } from '../../src/integrations/funasr-compute/kubernetes.js';
import { listDocumentParsePods, registerDocumentParsePodAdminRoute } from '../../src/modules/admin/document-parse-pods.js';

const createdAt = '2026-12-16T01:00:00Z';
const scheduledAt = '2026-12-16T01:01:00Z';
const readyAt = '2026-12-16T01:02:00Z';

function pod(name: string, workload: string, phase: string, conditions: object[], extraStatus = {}, deleting = false) {
  return {
    metadata: {
      name, labels: { 'app.kubernetes.io/name': workload }, creationTimestamp: createdAt,
      ...(deleting ? { deletionTimestamp: readyAt } : {}),
    },
    spec: { nodeSelector: { 'alibabacloud.com/nodepool-id': 'npdocling12345678' }, containers: [{ name: 'docling', resources: { requests: { cpu: '16', memory: '24Gi' }, limits: { memory: '32Gi' } } }] },
    status: { phase, conditions, ...extraStatus },
  };
}

const pending = pod('docling-cpu-00000-abcde', 'docling-cpu', 'Pending', [
  { type: 'PodScheduled', status: 'False', reason: 'Unschedulable' },
]);
const ready = pod('docling-cpu-elastic-00000-fghij', 'docling-cpu-elastic', 'Running', [
  { type: 'PodScheduled', status: 'True', lastTransitionTime: scheduledAt },
  { type: 'Ready', status: 'True', lastTransitionTime: readyAt },
]);

describe('Admin document parser Pods', () => {
  it('lists both Docling Pods in the same pool and distinguishes requests, limits and live usage', async () => {
    const request = vi.fn<KubernetesTransport>()
      .mockResolvedValueOnce({ items: [ready, pending, pod('different-123', 'another-workload', 'Running', [])] })
      .mockResolvedValueOnce({
        timestamp: new Date().toISOString(),
        containers: [{ name: 'docling', usage: { cpu: '1750000000n', memory: '1048576Ki' } }],
      });
    expect(await listDocumentParsePods(request)).toEqual([
      {
        name: pending.metadata.name, poolId: 'npdocling12345678', state: 'pending', reason: 'Unschedulable',
        createdAt: '2026-12-16T01:00:00.000Z', scheduledAt: null, readyAt: null,
        cpu: { requested: 16, limit: null, used: null },
        memory: { requested: 24 * 2 ** 30, limit: 32 * 2 ** 30, used: null }, gpu: false,
      },
      {
        name: ready.metadata.name, poolId: 'npdocling12345678', state: 'ready', reason: null,
        createdAt: '2026-12-16T01:00:00.000Z', scheduledAt: '2026-12-16T01:01:00.000Z', readyAt: '2026-12-16T01:02:00.000Z',
        cpu: { requested: 16, limit: null, used: 1.75 },
        memory: { requested: 24 * 2 ** 30, limit: 32 * 2 ** 30, used: 2 ** 30 }, gpu: false,
      },
    ]);
    const snapshotPath = new URL(request.mock.calls[0]![0].path, 'https://kubernetes.example');
    expect(snapshotPath.pathname).toBe('/api/v1/namespaces/ns-applications/pods');
    expect(snapshotPath.searchParams.get('labelSelector')).toBe('app.kubernetes.io/name in (docling-cpu,docling-cpu-elastic)');
    expect(request.mock.calls[1]![0]).toEqual({
      method: 'GET', path: '/apis/metrics.k8s.io/v1beta1/namespaces/ns-applications/pods/' + ready.metadata.name,
    });
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('preserves state without usage and prioritizes failed and terminating Pods over readiness', async () => {
    const request = vi.fn<KubernetesTransport>()
      .mockResolvedValueOnce({ items: [
        ready,
        pod('docling-failed', 'docling-cpu', 'Failed', ready.status.conditions, { reason: 'Evicted' }, true),
        pod('docling-terminating', 'docling-cpu', 'Running', ready.status.conditions, {}, true),
      ] })
      .mockRejectedValueOnce(new Error('Metrics API not available'));
    expect(await listDocumentParsePods(request)).toMatchObject([
      { name: ready.metadata.name, state: 'ready', cpu: { used: null }, memory: { used: null } },
      { name: 'docling-failed', state: 'failed', reason: 'Evicted' },
      { name: 'docling-terminating', state: 'terminating' },
    ]);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('keeps the route behind Admin auth and reports an inaccessible cluster without exposing errors', async () => {
    const app = Fastify();
    app.setErrorHandler<FastifyError>((error, req, reply) => {
      reply.code(error.statusCode ?? 500).send(failure('ADMIN_UNAUTHORIZED', 'unauthorized', req.id));
    });
    const request = vi.fn<KubernetesTransport>().mockRejectedValue(new Error('internal response'));
    const auth = vi.fn(async req => {
      if (req.headers.cookie !== 'test-admin') throw Object.assign(new Error('unauthorized'), { statusCode: 401 });
    });
    registerDocumentParsePodAdminRoute(app, auth, request);
    try {
      const url = '/admin/api/v1/document-parser/pods';
      expect((await app.inject({ url })).statusCode).toBe(401);
      expect(request).not.toHaveBeenCalled();
      const response = await app.inject({ url, headers: { cookie: 'test-admin' } });
      expect(response.statusCode).toBe(200);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.json()).toMatchObject({ success: true, data: { status: 'unavailable', items: [] } });
    } finally { await app.close(); }
  });
});
