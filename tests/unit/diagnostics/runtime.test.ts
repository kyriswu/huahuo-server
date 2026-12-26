import { describe, expect, it, vi } from 'vitest';
import type { KubernetesOverview } from '../../../src/contracts/admin-kubernetes.js';
import { readDecision } from '../../../src/modules/diagnostics/agent-protocol.js';
import { addChart } from '../../../src/modules/diagnostics/charts.js';
import { RuntimeDiagnostics } from '../../../src/modules/diagnostics/runtime.js';

const test = { environment: 'test' as const, lokiOrigin: 'http://localhost:3100' };
const signal = AbortSignal.timeout(5000);
const now = Math.floor(Date.now() / 1000);
const cluster = { overview: vi.fn<() => Promise<KubernetesOverview>>() };

describe('read-only runtime investigation', () => {
  it('reads queue history from the same test datasource and keeps absent series distinct from zero', async () => {
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async input => {
      const url = new URL(String(input));
      const result = url.searchParams.get('query')?.includes('task_pending') ? [
        { metric: { queue: 'documents', credential: 'sensitive' }, values: [[now - 600, '0'], [now - 300, '12'], [now, '3']] },
      ] : [];
      return Response.json({ status: 'success', data: { resultType: 'matrix', result } });
    });
    const chart = vi.fn();
    const result = await new RuntimeDiagnostics(test, cluster, fetcher).inspect({ topic: 'queues', minutes: 20 }, signal, chart);
    expect(chart).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'line', points: [
        { label: new Date((now - 600) * 1000).toISOString(), value: 0 },
        { label: new Date((now - 300) * 1000).toISOString(), value: 12 },
        { label: new Date(now * 1000).toISOString(), value: 3 },
      ],
    }));
    expect(JSON.stringify(chart.mock.calls)).not.toContain('sensitive');
    expect(result).toContain('queue=documents');
    expect(result).toContain('起点 0，峰值 12');
    expect(result).toContain('最后 3');
    expect(result).toContain('该窗口无样本');
    expect(result).not.toContain('sensitive');
    for (const [input, init] of fetcher.mock.calls) {
      const url = new URL(String(input));
      expect(url.pathname).toBe('/api/v1/query_range');
      expect(url.searchParams.get('query')).toContain('env="test"');
      expect(init?.method).toBe('GET');
    }
  });

  it('replaces the initial chart when a second query corrects the window for the same node', async () => {
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async input => {
      const url = new URL(String(input));
      const start = Number(url.searchParams.get('start'));
      const result = url.searchParams.get('query')?.startsWith('node_load1') ? [{
        metric: { host: 'node-a' }, values: [[start, '0.01'], [start + 30, start === now - 3600 ? '2.7' : '1.56']],
      }] : [];
      return Response.json({ status: 'success', data: { resultType: 'matrix', result } });
    });
    const runtime = new RuntimeDiagnostics(test, cluster, fetcher);
    const charts: Parameters<typeof addChart>[0] = [];
    for (const offset of [1800, 2700]) {
      const at = new Date((now - offset) * 1000).toISOString();
      await runtime.inspect({ topic: 'nodes', at, minutes: 30 }, signal, chart => addChart(charts, chart));
    }
    expect(charts).toHaveLength(1);
    expect(charts[0]?.points[0]?.label).toBe(new Date((now - 3600) * 1000).toISOString());
    expect(charts[0]?.points[1]?.value).toBe(2.7);
  });

  it('keeps the requested queue when more than four queues have zero waiting tasks', async () => {
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async input => {
      const query = new URL(String(input)).searchParams.get('query');
      const result = query?.includes('task_pending') ?
        ['documents', 'indexing', 'maintenance', 'voiceprint', 'transcription'].map(queue => ({
          metric: { queue }, values: [[now - 30, '0'], [now, '0']],
        })) : [];
      return Response.json({ status: 'success', data: { resultType: 'matrix', result } });
    });
    const chart = vi.fn();
    const text = await new RuntimeDiagnostics(test, cluster, fetcher)
      .inspect({ topic: 'queues' }, signal, chart, '录音转写队列有积压吗？');
    expect(text).toContain('queue=transcription：起点 0，峰值 0');
    expect(chart).toHaveBeenCalledWith(expect.objectContaining({
      title: '各队列等待任务数', context: expect.stringContaining('queue=transcription'),
      points: [expect.objectContaining({ value: 0 }), expect.objectContaining({ value: 0 })],
    }));
  });

  it('aggregates multiple service logs and K8s events without returning raw text or accepting arbitrary endpoints', async () => {
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async input => {
      const url = new URL(String(input)), query = url.searchParams.get('query');
      if (url.pathname === '/loki/api/v1/query_range') return Response.json({ status: 'success', data: {
        resultType: 'streams', result: [{ values: [[String(now) + '000000000',
          'test-pod\tFailedScheduling\tInsufficient cpu, private event details']] }],
      } });
      const metric = query?.includes('kubernetes-events') ? { namespace: 'ns-applications', reason: 'Unhealthy', type: 'Warning' } :
        { service: 'huahuo-server', dimension: 'DEPENDENCY_TIMEOUT', msg: 'private record' };
      const result = [{ metric, value: [now, '19'] }];
      if (metric.dimension) result.push({ metric: { ...metric, dimension: 'UPSTREAM_ERROR' }, value: [now, '5'] });
      return Response.json({ status: 'success', data: { resultType: 'vector', result } });
    });
    const runtime = new RuntimeDiagnostics(test, cluster, fetcher);
    const args = { topic: 'logs', term: 'timeout', groupBy: 'errorCode', minutes: 25 } as const;
    const chart = vi.fn();
    const result = await runtime.inspect(args, signal, chart);
    expect(chart).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'bar', points: [
        { label: 'DEPENDENCY_TIMEOUT · huahuo-server', value: 19 },
        { label: 'UPSTREAM_ERROR · huahuo-server', value: 5 },
      ],
    }));
    expect(result).toContain('dimension=DEPENDENCY_TIMEOUT 共 19 条');
    expect(result).not.toContain('private record');
    const events = await runtime.inspect({ topic: 'events' }, signal);
    expect(events).toContain('reason=Unhealthy');
    expect(events).toContain('可用 CPU 不足以满足 Pod 的资源请求');
    expect(events).not.toContain('private event details');
    const queries = fetcher.mock.calls.map(([request]) => new URL(String(request)).searchParams.get('query'));
    expect(queries[0]).toContain('sum by (service,dimension)');
    expect(queries[0]).toContain('{env="test",service=~".+"} |= "timeout"');
    expect(queries[1]).toContain('namespace=~"ns-applications|ns-monitoring"');
    expect(queries[2]).toContain('namespace=~"ns-applications|ns-monitoring"');
    expect(await new RuntimeDiagnostics({ ...test, environment: 'production' }, cluster, fetcher)
      .inspect(args, signal)).toContain('没有配置');
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(() => readDecision({ calls: [{ tool: 'readRuntime', args: { ...args, url: 'https://example.com' } }] })).toThrow();
  });

  it('keeps current node usage separate from a historical window', async () => {
    const nodeUsage = vi.fn(async () => [{ name: 'test-node', at: new Date().toISOString(), cpu: 0.8, memory: 256 * 1048576 }]);
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () =>
      Response.json({ status: 'success', data: { resultType: 'matrix', result: [] } }));
    const runtime = new RuntimeDiagnostics(test, { ...cluster, nodeUsage }, fetcher);
    expect(await runtime.inspect({ topic: 'nodes' }, signal)).toContain('test-node · 0.8 核 CPU');
    fetcher.mockClear();
    const history = await runtime.inspect({ topic: 'nodes', minutes: 6, at: new Date(Date.now() - 3_600_000).toISOString() }, signal);
    expect(history).toContain('该窗口无样本');
    expect(history).not.toContain('当前资源样本');
    expect(nodeUsage).toHaveBeenCalledTimes(1);
    const historyQueries = fetcher.mock.calls.map(([request]) => new URL(String(request)).searchParams);
    expect(historyQueries.find(params => params.get('query')?.startsWith('node_load1'))?.get('step')).toBe('15');
    expect(historyQueries.map(params => params.get('query'))).toContain(
      '100 * (1 - sum by (host,instance) (rate(node_cpu_seconds_total{job="node_exporter",env="test",mode="idle"}[5m])) / ' +
      'sum by (host,instance) (rate(node_cpu_seconds_total{job="node_exporter",env="test"}[5m])))',
    );
  });
});
