import { describe, expect, it } from 'vitest';
import type { ComputeStatus } from '../../src/contracts/compute-status.js';
import type { KubernetesOverview, KubernetesPod, KubernetesWorkload } from '../../src/contracts/admin-kubernetes.js';
import { getServiceSnapshot, isElasticStandby, serviceNodes, serviceEdges } from '../../admin-ui/src/service-topology-data.js';

function workload(name: string, ready: number, desired: number, state: KubernetesWorkload['state'] = 'ready'): KubernetesWorkload {
  return { name, namespace: 'ns-applications', kind: 'Deployment', uid: name, generation: 1, ready, desired, current: desired,
    state, createdAt: null, reason: null, restartable: true, migrationBlock: null, pinnedHostname: null, managedPin: false };
}
function pod(owner: string, nodeName: string | null, state: KubernetesPod['state'] = 'ready'): KubernetesPod {
  return { owner, nodeName, state, namespace: 'ns-applications', name: `${owner}-pod`, uid: `${owner}-${nodeName}`, restarts: 0,
    reason: null, message: null, createdAt: null, containers: [] };
}
function overview(workloads: KubernetesWorkload[], pods: KubernetesPod[] = []): KubernetesOverview {
  return { status: 'available', observedAt: new Date().toISOString(), environment: 'test', operationsEnabled: false, workloads, pods, nodes: [] };
}
const service = (id: string) => serviceNodes.find(node => node.id === id)!;

describe('admin service topology', () => {
  it('reports real replica counts and distinct assigned nodes for a service group', () => {
    const view = overview([workload('huahuo-scheduler', 2, 2), workload('redis', 1, 1)], [
      pod('Deployment/huahuo-scheduler', 'node-a'), pod('Deployment/huahuo-scheduler', 'node-b'), pod('Deployment/redis', 'node-a'),
      pod('Deployment/other', 'node-c'),
    ]);
    expect(getServiceSnapshot(service('scheduler'), view)).toMatchObject({ label: '已就绪', count: '3 / 3', nodes: 2, tone: 'success' });
  });
  it('distinguishes an unavailable snapshot, missing workloads and unprobed cloud models', () => {
    expect(getServiceSnapshot(service('server'))).toMatchObject({ label: '状态未知', count: '—', nodes: null });
    expect(getServiceSnapshot(service('scheduler'), overview([workload('redis', 1, 1)]))).toMatchObject({ label: '部分未观测', missing: ['huahuo-scheduler'], tone: 'warning' });
    expect(getServiceSnapshot(service('model'), overview([]))).toMatchObject({ label: '外部能力', count: '—', tone: 'neutral' });
  });
  it('keeps elastic Pending distinct from actual container failure', () => {
    const rows = [workload('docling-cpu', 0, 5, 'degraded'), workload('funasr-cpu', 0, 1, 'starting'), workload('huahuo-voiceprint', 1, 1)];
    expect(getServiceSnapshot(service('compute'), overview(rows, [pod('Deployment/docling-cpu', null, 'pending')]))).toMatchObject({ label: '按需 / 未就绪', count: '1 / 7', tone: 'warning' });
    expect(getServiceSnapshot(service('compute'), overview(rows, [pod('Deployment/docling-cpu', 'node-a', 'failed')]))).toMatchObject({ label: '异常', tone: 'danger' });
  });
  it('uses a fresh zero-node Worker standby report to explain progress deadline without hiding errors', () => {
    const now = Date.now();
    const row = { ...workload('funasr-cpu', 0, 1, 'degraded'), reason: 'ProgressDeadlineExceeded' };
    const pending = { ...pod('Deployment/funasr-cpu', null, 'pending'), reason: 'Unschedulable', message: "0/3 nodes are available: 3 node(s) didn't match Pod's node affinity/selector." };
    const report: ComputeStatus = { target: { kind: 'ack-node-pool', device: 'cpu', regionId: 'test', clusterId: 'test', nodePoolId: 'pool', name: 'pool' },
      state: 'standby', queued: 0, active: 0, nodes: { actual: 0, desired: 0 }, submissionSlots: null, releaseEligibleAt: null, observedAt: now };
    const reports = { 'funasr-cpu': { snapshot: report } };
    expect(isElasticStandby(row, [pending], reports, now)).toBe(true);
    const view = overview([workload('docling-cpu', 5, 5), row, workload('huahuo-voiceprint', 1, 1)], [pending]);
    expect(getServiceSnapshot(service('compute'), view, reports)).toMatchObject({ label: '按需待命', count: '6 / 7', standby: [row.uid] });
    expect(isElasticStandby(row, [pending], reports, now + 61_000)).toBe(false);
    expect(isElasticStandby(row, [pending], { 'funasr-cpu': { snapshot: { ...report, queued: 1 } } }, now)).toBe(false);
    expect(isElasticStandby(row, [{ ...pending, state: 'failed' }], reports, now)).toBe(false);
    expect(isElasticStandby(row, [{ ...pending, message: 'Insufficient cpu' }], reports, now)).toBe(false);
    expect(getServiceSnapshot(service('compute'), view)).toMatchObject({ label: '异常', tone: 'danger' });
  });
  it('has no dangling or overlapping catalog positions', () => {
    const ids = new Set(serviceNodes.map(node => node.id));
    expect(ids.size).toBe(serviceNodes.length);
    for (const edge of serviceEdges) expect(ids.has(edge.from) && ids.has(edge.to)).toBe(true);
    for (const field of ['position', 'compact'] as const) {
      const occupied = new Set<string>();
      for (const node of serviceNodes) {
        const [row, col, span = 1] = node[field];
        for (let offset = 0; offset < span; offset++) {
          const key = `${row}/${col + offset}`; expect(occupied.has(key)).toBe(false); occupied.add(key);
        }
      }
    }
  });
});
