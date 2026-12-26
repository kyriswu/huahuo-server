import type { KubernetesDashboard } from '../admin/kubernetes-dashboard.js';
import type { readCurrentNodeUsage, readCurrentPodUsage } from '../admin/workload-pods.js';
import type { RuntimeQuery } from './agent-protocol.js';
import type { DiagnosticSettings } from './config.js';
import { redact } from './log-text.js';
import { readJsonResponse } from './remote.js';
import type { ChartSink } from './charts.js';

const testPrometheus = 'http://prometheus.ns-monitoring.svc.cluster.local:9090';
const visibleLabels = new Set(['service','role','host','node','instance','pod','namespace','route','dependency',
  'operation','queue','state','stage','status','statusCode','errorCode','event','outcome','condition','reason','type','dimension']);
type Window = { start: number; end: number };
type Metric = [label: string, expression: string];
type PodUsage = (name: string) => ReturnType<typeof readCurrentPodUsage>;
type ClusterReader = Pick<KubernetesDashboard,'overview'> & {
  podUsage?: PodUsage;
  nodeUsage?: () => ReturnType<typeof readCurrentNodeUsage>;
};

function object(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function windowFor({ at, minutes = 30 }: RuntimeQuery, now = Date.now()): Window | undefined {
  const focus = at ? Date.parse(at) : now;
  if (at && (!/(?:Z|[+-]\d\d:\d\d)$/.test(at) || !Number.isFinite(focus) || focus > now + 120_000)) return;
  const span = minutes * 60_000, end = at ? Math.min(now, focus + span / 2) : now;
  return end > span ? { start: end - span, end } : undefined;
}

const timestamp = (ms: number) => new Date(ms).toISOString();
const quote = (value: string) => JSON.stringify(value);
const filter = (field: string, value?: string) => value ? ',' + field + '=' + quote(value) : '';
const round = (value: number) => Number(value.toPrecision(3));
const labels = (value: unknown) => Object.entries(object(value)).flatMap(([key, item]) =>
  visibleLabels.has(key) && typeof item === 'string' && /^[A-Za-z0-9/_.:*-]{1,160}$/.test(item)
    ? [key + '=' + redact(item)] : []).join(' ');

const kubeHints: [RegExp, string][] = [
  [/insufficient cpu/i, '可用 CPU 不足以满足 Pod 的资源请求'],
  [/insufficient memory/i, '可用内存不足以满足 Pod 的资源请求'],
  [/volume node affinity/i, '存储卷限制了可调度节点'],
  [/didn.t match.*(?:node affinity|selector)|match(?:es)? no node/i, '节点不满足 Pod 的亲和性或节点选择条件'],
  [/untolerated taint/i, 'Pod 未配置节点要求的容忍条件'],
  [/unbound.*persistentvolumeclaim/i, 'Pod 需要的持久卷尚未绑定'],
  [/readiness probe failed/i, '容器通过不了就绪检查'],
  [/liveness probe failed/i, '容器通过不了存活检查'],
  [/oomkilled|out of memory/i, '容器达到内存上限或触发内存回收'],
];
const evidencePath = /^[a-z0-9][a-z0-9.-]{0,119}$/i;

function warningEvidence(values: unknown[]) {
  const seen = new Set<string>();
  return values.flatMap(raw => {
    const rows = object(raw).values;
    if (!Array.isArray(rows)) return [];
    return rows.flatMap(row => {
      if (!Array.isArray(row) || typeof row[0] !== 'string' || !/^\d{16,20}$/.test(row[0]) || typeof row[1] !== 'string') return [];
      const [name, reason, message] = row[1].split('\t', 3);
      if (!name || !reason || !message || !evidencePath.test(name) || !evidencePath.test(reason)) return [];
      const hints = kubeHints.flatMap(([pattern, explanation]) => pattern.test(message) ? [explanation] : []);
      const key = [name, reason, ...hints].join(' · ');
      if (seen.has(key)) return [];
      seen.add(key);
      return [timestamp(Number(BigInt(row[0]) / 1_000_000n)) + ' ' + key];
    });
  }).slice(0, 8);
}

function metricQueries({ topic, service, node, metric }: RuntimeQuery): Metric[] {
  const app = 'job="application",env="test"' + filter('service', service) + filter('host', node);
  const host = 'job="node_exporter",env="test"' + filter('host', node);
  const nodes = 'job="kube-state-metrics"' + filter('node', node);
  const same = ['service', 'role'];
  const count = (name: string, by: string[], match: string) => `sum by (${by.join(',')}) (rate(${name}{${match}}[5m]))`;
  const percentile = (name: string, by: string[], match: string) =>
    `histogram_quantile(0.95,${count(name + '_bucket', ['le', ...by], match)})`;
  switch (topic) {
    case 'nodes': {
      // Normalize by observed CPU time so a partial scrape window does not look like CPU usage.
      const cpuIdle = count('node_cpu_seconds_total', ['host', 'instance'], host + ',mode="idle"');
      const cpuTotal = count('node_cpu_seconds_total', ['host', 'instance'], host);
      return [
        ['主机一分钟负载', `node_load1{${host}}`],
        ['主机 CPU 使用率 %', `100 * (1 - ${cpuIdle} / ${cpuTotal})`],
        ['主机内存使用率 %', `100 * (1 - node_memory_MemAvailable_bytes{${host}} / node_memory_MemTotal_bytes{${host}})`],
        ['K8s 节点压力（1 表示存在）', `kube_node_status_condition{${nodes},status="true",condition=~"MemoryPressure|DiskPressure|PIDPressure"}`],
      ];
    }
    case 'services': return [
      ['HTTP 完成请求/秒', count('http_requests_total', same, app)],
      ['HTTP 5xx/秒', count('http_requests_total', same, app + ',status=~"5.."')],
      ['HTTP 延迟 p95 秒', percentile('http_request_duration_seconds', same, app)],
      ['服务监控可达（0 表示采集失败）', `min by (service,role) (up{${app}})`],
    ];
    case 'dependencies': return [
      ['下游请求/秒（按结果）', count('http_client_requests_total', ['service','dependency','operation','outcome'], app)],
      ['下游延迟 p95 秒', percentile('http_client_request_duration_seconds', ['service','dependency','operation'], app)],
    ];
    case 'queues': return [
      ['各队列等待任务数', `max by (queue) (task_pending{${app}})`],
      ['最老等待任务秒数', `max by (queue) (task_oldest_waiting_seconds{${app}})`],
      ['队列快照距采集时刻秒数', `time() - max by (queue) (task_backlog_observed_timestamp_seconds{${app}})`],
      ['各阶段 p95 秒', percentile('task_stage_duration_seconds',['queue','stage'],app)],
      ['后台执行槽位（占用与容量）', `sum by (queue,state) (task_worker_slots{${app}})`],
    ];
    case 'metric': {
      if (!metric || !/^[A-Za-z_:][A-Za-z0-9_:]{0,119}$/.test(metric)) return [];
      if (metric.startsWith('kube_node_')) return [[metric, `${metric}{${nodes}}`]];
      if (metric.startsWith('kube_')) return [[metric, `${metric}{job="kube-state-metrics",namespace=~"ns-applications|ns-monitoring"}`]];
      return [[metric, `${metric}{env="test"${filter('service', service)}${filter('host', node)}}`]];
    }
    default: return [];
  }
}

function numericPoint(value: unknown): [number, number] | undefined {
  if (!Array.isArray(value) || typeof value[0] !== 'number' || typeof value[1] !== 'string' || !value[1].trim()) return;
  const metric = Number(value[1]);
  if (Number.isFinite(metric) && Number.isFinite(value[0]) && value[0] >= 0 && value[0] < 1e12) return [value[0], metric];
}

function timeseries(value: unknown) {
  const row = object(value);
  const points = Array.isArray(row.values) ? row.values.flatMap(item => {
    const point = numericPoint(item);
    return point ? [point] : [];
  }) : [];
  const first = points[0], last = points.at(-1);
  if (!first || !last) return [];
  const peak = points.reduce((highest, point) => point[1] > highest[1] ? point : highest, first);
  return [{ peak: peak[1], points, label: labels(row.metric), summary: [labels(row.metric), `起点 ${round(first[1])}，峰值 ${round(peak[1])}` +
    `（${timestamp(peak[0] * 1000)}），最后 ${round(last[1])}，${points.length} 个样本`].filter(Boolean).join('：') }];
}

export class RuntimeDiagnostics {
  constructor(
    private readonly settings: Pick<DiagnosticSettings,'environment' | 'lokiOrigin' | 'lokiToken'>,
    private readonly cluster: ClusterReader,
    private readonly request = fetch,
  ) {}

  async inspect(args: RuntimeQuery, signal: AbortSignal, onChart?: ChartSink, question = '') {
    if (this.settings.environment !== 'test') return '当前环境没有配置运行监控查询。';
    const window = windowFor(args);
    if (!window) return '没有可用的故障时间窗口。';
    if (args.topic === 'pods') return this.pods(args, signal);
    const scope = `测试环境 ${timestamp(window.start)} 至 ${timestamp(window.end)}`;
    if (args.topic === 'logs' || args.topic === 'events')
      return scope + '\n' + await this.aggregate(args, window, signal, onChart);
    const queries = metricQueries(args);
    if (!queries.length) return '没有给出可查的监控指标名。';
    const step = Math.max(args.topic === 'nodes' ? 15 : 30, Math.ceil((window.end - window.start) / 60_000));
    const nodeUsage = args.topic === 'nodes' && Date.now() - window.end < 120_000
      ? this.cluster.nodeUsage?.().catch(() => undefined) : undefined;
    const recording = /录音|转写|transcription/i.test(question);
    const preferred = (label: string) => args.topic === 'queues' && recording && label.split(' ').includes('queue=transcription');
    const findings = await Promise.all(queries.map(async ([title, expression]) => {
      try {
        const url = new URL('/api/v1/query_range', testPrometheus);
        url.search = new URLSearchParams({ query: expression, start: String(window.start / 1000), end: String(window.end / 1000),
          step: String(step), timeout: '5s', limit: '20' }).toString();
        const values = await this.query(url, 'matrix', signal);
        const series = values.flatMap(timeseries)
          .sort((a, b) => Number(preferred(b.label)) - Number(preferred(a.label)) || b.peak - a.peak)
          .slice(0, 4);
        return { title, series, text: title + '：' + (series.length ? '\n' + series.map(item => item.summary).join('\n') : '该窗口无样本') };
      } catch {
        signal.throwIfAborted();
        return { title, series: [], text: title + '：监控查询暂不可用' };
      }
    }));
    const currentNodes = (await nodeUsage)?.filter(item => !args.node || item.name === args.node) ?? [];
    signal.throwIfAborted();
    const current = currentNodes.length ? ['K8s 节点当前资源样本', ...currentNodes.slice(0,8).map(item =>
      `${item.name} · ${round(item.cpu)} 核 CPU · ${round(item.memory / 1048576)} MiB · ${item.at}`)] : [];
    if (onChart) {
      for (const { title, series } of findings) {
        const item = series.find(row => row.points.length >= 2 && row.points.length <= 120 &&
          row.points.every(([time, value]) => time < 8.64e12 && value >= 0 && value <= Number.MAX_SAFE_INTEGER) &&
          (!recording || (args.topic === 'queues' ? preferred(row.label) : /transcription|funasr|asr/i.test(row.label))));
        if (!item) continue;
        onChart({
          kind: 'line', title, unit: '', context: 'Prometheus · ' + (item.label || '测试环境') + ' · ' + timestamp(item.points[0]![0] * 1000).slice(0, 10),
          points: item.points.map(([time, value]) => ({ label: timestamp(time * 1000), value: round(value) })),
        });
        break;
      }
    }
    return [scope, 'Prometheus（Grafana 看板数据源）', ...findings.map(item => item.text), ...current].join('\n').slice(0, 4800);
  }

  private async aggregate({ topic, service, node, term, groupBy = 'service' }: RuntimeQuery,
    window: Window, signal: AbortSignal, onChart?: ChartSink) {
    const events = topic === 'events';
    const selector = events ? '{job="kubernetes-events",namespace=~"ns-applications|ns-monitoring"}' :
      `{env="test",service${service ? '=' + quote(service) : '=~".+"'}${filter('host', node)}}`;
    const terms = events ? [service, node, term] : [term];
    const search = terms.filter(value => value?.trim()).map(value => ' |= ' + quote(value!)).join('');
    const streamLabel = ['service','role','host','pod'].includes(groupBy);
    const dimensions = events ? 'namespace,type,reason' : groupBy === 'service' ? 'service' : 'service,' + (streamLabel ? groupBy : 'dimension');
    const parser = events ? ' | logfmt | reason!="" | __error__=""' : streamLabel ? '' :
      ' | json dimension=' + quote(groupBy) + ' | dimension!="" | __error__=""';
    const span = Math.floor((window.end - window.start) / 1000);
    const query = `topk(15, sum by (${dimensions})(count_over_time(${selector}${search}${parser} [${span}s])))`;
    const headers = this.settings.lokiToken ? { Authorization: 'Bearer ' + this.settings.lokiToken } : undefined;
    const details = events ? this.warnings(selector + search, window, signal, headers) : undefined;
    try {
      const url = new URL('/loki/api/v1/query', this.settings.lokiOrigin);
      url.search = new URLSearchParams({ query, time: String(BigInt(Math.floor(window.end)) * 1_000_000n) }).toString();
      const values = await this.query(url, 'vector', signal, headers);
      const rows = values.flatMap(raw => {
        const row = object(raw), point = numericPoint(row.value);
        const label = labels(row.metric);
        if (!point || !label) return [];
        const keys = events ? ['reason', 'type', 'namespace'] : [streamLabel ? groupBy : 'dimension', 'service'];
        const fields = new Map(label.split(' ').map(part => [part.split('=')[0], part.split('=')[1]]));
        const group = [...new Set(keys)].map(key => fields.get(key)).filter(Boolean).join(' · ');
        return [{ label, group: group || label, value: point[1] }];
      });
      const title = events ? 'Loki 中的 K8s 事件记录（按类型和原因汇总，可能有重复上报）' : `Loki 记录数（按 ${groupBy} 汇总，最多 15 组）`;
      const notes = await details;
      if (rows.length > 1) {
        onChart?.({
          kind: 'bar', title: events ? 'K8s 事件分布' : '日志记录数 · ' + groupBy,
          context: 'Loki · ' + timestamp(window.start) + ' 至 ' + timestamp(window.end) + ' · 前 ' + Math.min(8, rows.length) + ' 组',
          unit: '条', points: rows.slice(0, 8).map(row => ({ label: row.group, value: row.value })),
        });
      }
      return title + (rows.length ? '\n' + rows.map(row => row.label + ' 共 ' + row.value + ' 条').join('\n') : '：这个窗口没有匹配记录') +
        (notes?.length ? '\nK8s 警告事件样本\n' + notes.join('\n') : '');
    } catch {
      const notes = await details;
      signal.throwIfAborted();
      return 'Loki 本次未返回可用的汇总结果。' + (notes?.length ? '\nK8s 警告事件样本\n' + notes.join('\n') : '');
    }
  }

  private async warnings(selector: string, window: Window, signal: AbortSignal, headers?: Record<string,string>) {
    try {
      const url = new URL('/loki/api/v1/query_range', this.settings.lokiOrigin);
      const query = selector + ' | logfmt | type="Warning" | __error__="" | line_format ' + quote('{{.name}}\t{{.reason}}\t{{.msg}}');
      url.search = new URLSearchParams({ query, start: String(BigInt(Math.floor(window.start)) * 1_000_000n),
        end: String(BigInt(Math.floor(window.end)) * 1_000_000n), limit: '12' }).toString();
      return warningEvidence(await this.query(url, 'streams', signal, headers));
    } catch { return []; }
  }

  private async pods({ service, node }: RuntimeQuery, signal: AbortSignal) {
    signal.throwIfAborted();
    const snapshot = await this.cluster.overview();
    signal.throwIfAborted();
    if (snapshot.status !== 'available' || snapshot.environment !== 'test') return 'K8s 当前状态暂不可读。';
    const nodes = snapshot.nodes.filter(item => !node || item.name === node || item.hostname === node);
    const names = new Set(nodes.map(item => item.name));
    const pods = snapshot.pods.filter(pod => (!node || !!pod.nodeName && names.has(pod.nodeName)) &&
      (!service || pod.name === service || pod.name.startsWith(service + '-')));
    const issues = [...pods].sort((a, b) => Number(b.state !== 'ready') - Number(a.state !== 'ready') || b.restarts - a.restarts);
    const podUsage = this.cluster.podUsage;
    const samples = podUsage ? await Promise.allSettled(issues.filter(pod => pod.namespace === 'ns-applications' &&
      (pod.state === 'ready' || pod.state === 'starting')).slice(0, 10).map(async pod => [pod.name, await podUsage(pod.name)] as const)) : [];
    signal.throwIfAborted();
    const usage = samples.flatMap(sample => sample.status === 'fulfilled' && sample.value[1] ? [sample.value] : [])
      .sort((a, b) => b[1]!.cpu - a[1]!.cpu);
    return [
      `K8s 当前快照 ${snapshot.observedAt}，匹配 ${nodes.length} 个节点、${pods.length} 个 Pod`,
      ...nodes.slice(0, 8).map(item => `节点 ${item.name} ${item.ready ? '就绪' : '未就绪'} ` +
        (item.schedulable ? '可调度' : '暂停调度') + (item.pressures.length ? '，压力：' + item.pressures.join('、') : '')),
      ...issues.slice(0, 10).map(pod => `${pod.name} · 节点 ${pod.nodeName ?? '待调度'} · ${pod.state} · 重启 ${pod.restarts}` +
        (pod.reason ? ' · ' + redact(pod.reason).slice(0, 100) : '')),
      ...(usage.length ? ['当前 Pod 资源样本（有采样的前 10 个应用 Pod，按 CPU 排序）',
        ...usage.map(([name, point]) => `${name} · ${round(point!.cpu)} 核 CPU · ${round(point!.memory / 1048576)} MiB · ${point!.at}`)] :
        ['所查 Pod 当前没有可用的资源样本。']),
    ].join('\n').slice(0, 4500);
  }

  private async query(url: URL, type: 'matrix' | 'vector' | 'streams', signal: AbortSignal, headers?: Record<string,string>) {
    const payload = object(await readJsonResponse(await this.request(url, {
      method: 'GET', redirect: 'error', headers, signal: AbortSignal.any([signal, AbortSignal.timeout(7000)]),
    }), 512 * 1024));
    const data = object(payload.data);
    if (payload.status !== 'success' || data.resultType !== type || !Array.isArray(data.result)) throw Error('DIAGNOSTICS_MONITOR_INVALID');
    return data.result as unknown[];
  }
}
