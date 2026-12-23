import type { KubernetesOverview, KubernetesPod, KubernetesWorkload } from '../../src/contracts/admin-kubernetes.js';
import type { ComputeStatus } from '../../src/contracts/compute-status.js';

export type FlowKind = 'access' | 'intelligence' | 'async' | 'storage' | 'monitor';
export type Scene = 'all' | 'doc' | 'speech' | 'semantic' | 'chat';
export type Position = readonly [row: number, column: number, span?: number];
export interface ServiceNode {
  id: string; name: string; description: string; summary: string; kind: FlowKind;
  position: Position; compact: Position; workloads?: readonly string[];
  namespace?: 'ns-monitoring'; elastic?: readonly string[]; external?: readonly string[];
}
export interface ServiceEdge {
  from: string; to: string; kind: FlowKind; label: string; scenes: readonly Scene[];
  route: 'vertical' | 'branch' | 'data' | 'horizontal' | 'cross'; secondary?: boolean;
}

// The topology is a service catalog. Add a component, its workload selectors, position and edges here.
// Live replica counts always come from the existing read-only Kubernetes overview.
export const serviceNodes: ServiceNode[] = [
  { id: 'entry', name: '接入端', summary: 'App / Web / 管理端', kind: 'access', position: [1, 2], compact: [1, 1, 2],
    workloads: ['huahuo-h5', 'huahuo-admin', 'huahuo-auth'], external: ['Nginx / 客户端'], description: '客户端和管理端经统一 HTTPS 入口访问花火业务。' },
  { id: 'server', name: 'Huahuo Server', summary: '核心业务服务', kind: 'access', position: [2, 2], compact: [2, 1, 2],
    workloads: ['huahuo-api'], description: '统一受理业务、鉴权、资产和任务；同步调用 Agent，异步任务与 Outbox 同事务持久化。' },
  { id: 'agent', name: 'Agent', summary: '智能编排与语义理解', kind: 'intelligence', position: [3, 1], compact: [3, 1],
    workloads: ['huahuo-agent'], description: '处理对话、标题、语义和洞察，调度模型与工具并读取 Server 数据。' },
  { id: 'scheduler', name: '任务调度', summary: 'Scheduler / Redis', kind: 'async', position: [3, 3], compact: [3, 2],
    workloads: ['huahuo-scheduler', 'redis'], description: '扫描持久化 Outbox、投递 BullMQ 任务，处理补查、重试和恢复。' },
  { id: 'model', name: 'AI 模型服务', summary: '推理、向量化、语义评审', kind: 'intelligence', position: [4, 1], compact: [4, 1],
    external: ['LLM', 'Embedding', 'Jev / TypeSafe'], description: '提供模型推理、文本向量化和语义关系评审。' },
  { id: 'data', name: '数据与检索', summary: '业务存储与索引', kind: 'storage', position: [4, 2], compact: [5, 1],
    workloads: ['huahuo-manticore'], external: ['PostgreSQL / RDS', 'OSS', 'Milvus / Zilliz'], description: 'Server 读写业务状态；Worker 保存处理结果、文件产物和索引。' },
  { id: 'worker', name: 'Worker', summary: '任务消费与资源调度', kind: 'async', position: [4, 3], compact: [4, 2],
    workloads: ['huahuo-worker'], description: '消费消息、维护租约、调用 Agent 或计算服务，调度弹性资源、处理回调并写回结果。' },
  { id: 'compute', name: '文档与语音处理', summary: '解析 / 转写 / 声纹', kind: 'async', position: [5, 3], compact: [5, 2],
    workloads: ['docling-cpu', 'funasr-cpu', 'huahuo-voiceprint'], elastic: ['docling-cpu', 'funasr-cpu'], external: ['FunASR ACS GPU'],
    description: '按任务需求启停文档、语音 CPU / GPU 算力，配合声纹服务完成任务并回传结果。' },
  { id: 'monitor', name: '监控与日志', summary: '运行指标与异常排查', kind: 'monitor', position: [5, 2], compact: [6, 1, 2],
    namespace: 'ns-monitoring', description: '全局收集应用与 Kubernetes 的日志、任务指标和资源状态，通过 Grafana 排查异常。' },
];
export const serviceEdges: ServiceEdge[] = [
  { from: 'entry', to: 'server', kind: 'access', label: 'HTTPS / 鉴权', scenes: ['doc', 'speech', 'semantic', 'chat'], route: 'vertical' },
  { from: 'server', to: 'agent', kind: 'intelligence', label: '智能调用', scenes: ['chat'], route: 'branch' },
  { from: 'server', to: 'scheduler', kind: 'async', label: '异步任务', scenes: ['doc', 'speech', 'semantic'], route: 'branch' },
  { from: 'agent', to: 'model', kind: 'intelligence', label: '模型调用', scenes: ['semantic', 'chat'], route: 'vertical' },
  { from: 'scheduler', to: 'worker', kind: 'async', label: '队列消费', scenes: ['doc', 'speech', 'semantic'], route: 'vertical' },
  { from: 'server', to: 'data', kind: 'storage', label: '状态读写', scenes: ['doc', 'speech', 'semantic', 'chat'], route: 'data' },
  { from: 'worker', to: 'data', kind: 'storage', label: '结果写回', scenes: ['doc', 'speech', 'semantic'], route: 'horizontal' },
  { from: 'worker', to: 'compute', kind: 'async', label: '算力调度', scenes: ['doc', 'speech'], route: 'vertical' },
  { from: 'worker', to: 'monitor', kind: 'monitor', label: '全链路观测', scenes: ['doc', 'speech', 'semantic'], route: 'branch' },
  { from: 'worker', to: 'agent', kind: 'intelligence', label: '语义 / 洞察', scenes: ['semantic'], route: 'cross', secondary: true },
];
export const scenes: { id: Scene; name: string; description: string }[] = [
  { id: 'all', name: '整体拓扑', description: '业务进入 Server，按同步智能服务和异步任务分流。Worker 执行后台任务，将结果写回共享数据层。' },
  { id: 'doc', name: '文档解析', description: '接入端 → Server → 任务调度 → Worker → Docling → 结果写回数据与检索。' },
  { id: 'speech', name: '语音转写', description: '接入端 → Server → 任务调度 → Worker → FunASR / Voiceprint → 写回转写结果。' },
  { id: 'semantic', name: '语义 / 洞察', description: 'Server 创建任务 → 调度 → Worker 调用 Agent / AI 模型 → 保存关系、洞察和索引。' },
  { id: 'chat', name: 'AI 对话', description: '接入端 → Server → Agent → AI 模型与业务数据 → 返回对话结果。' },
];
export const flowLabels: Record<FlowKind, string> = { access: '业务请求', intelligence: '智能能力', async: '异步执行', storage: '数据读写', monitor: '观测' };

export const workloadStateLabels: Record<KubernetesWorkload['state'], string> = {
  ready: '已就绪', starting: '未就绪 / 更新中', degraded: '异常 / 未就绪', stopped: '已停止', stopping: '停止中',
};
export interface ComputeReport { snapshot: ComputeStatus | null; ackUnavailable?: boolean }
export type ElasticReports = Partial<Record<string, ComputeReport>>;

// A zero-sized pool is healthy standby only when the Worker confirms zero demand,
// and every existing compute Pod is unscheduled specifically because of node selection.
// Retain the Kubernetes reason for inspection, and never mask a failed container.
export function isElasticStandby(row: KubernetesWorkload, pods: KubernetesPod[], reports: ElasticReports, now = Date.now()): boolean {
  if (row.namespace !== 'ns-applications' || row.desired === 0 || row.ready !== 0 || (row.reason && row.reason !== 'ProgressDeadlineExceeded')) return false;
  const report = reports[row.name], status = report?.snapshot;
  if (report?.ackUnavailable || !status || status.target.device !== 'cpu' || status.state !== 'standby' || status.nodes?.actual !== 0 || status.nodes.desired !== 0
    || status.queued !== 0 || status.active !== 0 || Math.abs(now - status.observedAt) > 60_000) return false;
  const owned = pods.filter(pod => pod.namespace === row.namespace && pod.owner === `${row.kind}/${row.name}`);
  return owned.length > 0 && owned.every(pod => pod.state === 'pending' && !pod.nodeName && pod.reason === 'Unschedulable'
    && /node affinity\/selector/.test(pod.message ?? ''));
}
export type StatusTone = 'success' | 'warning' | 'danger' | 'neutral';
export interface ServiceSnapshot {
  label: string; tone: StatusTone; count: string; workloads: KubernetesWorkload[];
  missing: string[]; nodes: number | null; standby: string[];
}
export function getServiceSnapshot(service: ServiceNode, overview?: KubernetesOverview, reports: ElasticReports = {}): ServiceSnapshot {
  const unavailable = { label: '状态未知', tone: 'neutral' as const, count: '—', workloads: [], missing: [], nodes: null, standby: [] };
  if (overview?.status !== 'available') return unavailable;
  const workloads = overview.workloads.filter(row => service.namespace ? row.namespace === service.namespace
    : row.namespace === 'ns-applications' && service.workloads?.includes(row.name));
  const missing = (service.workloads ?? []).filter(name => !workloads.some(row => row.name === name));
  if (!workloads.length) return { ...unavailable, label: service.external?.length && !missing.length ? '外部能力' : '未观测到', missing };
  const names = new Set(workloads.map(row => `${row.namespace}/${row.kind}/${row.name}`));
  const pods = overview.pods.filter(pod => names.has(`${pod.namespace}/${pod.owner}`));
  const nodes = new Set(pods.flatMap(pod => pod.nodeName ? [pod.nodeName] : [])).size;
  const ready = workloads.reduce((sum, row) => sum + row.ready, 0), desired = workloads.reduce((sum, row) => sum + row.desired, 0);
  const elastic = (row: KubernetesWorkload) => service.elastic?.includes(row.name);
  const standby = workloads.filter(row => elastic(row) && isElasticStandby(row, overview.pods, reports)).map(row => row.uid);
  const expectedElastic = workloads.some(row => elastic(row) && !standby.includes(row.uid) && row.ready < row.desired);
  const failed = pods.some(pod => pod.state === 'failed') || workloads.some(row => row.state === 'degraded' && !standby.includes(row.uid) && (!elastic(row) || Boolean(row.reason)));
  const unsettled = workloads.some(row => !elastic(row) && row.state !== 'ready');
  const stopped = desired === 0 && workloads.every(row => row.state === 'stopped');
  const label = failed ? '异常' : missing.length ? '部分未观测' : stopped ? '已停止' : unsettled ? '未就绪' : expectedElastic ? '按需 / 未就绪' : standby.length ? '按需待命' : service.external?.length ? '集群组件就绪' : '已就绪';
  const tone = failed ? 'danger' : stopped && !missing.length ? 'neutral' : unsettled || expectedElastic || missing.length ? 'warning' : 'success';
  return { label, tone, count: `${ready} / ${desired}`, workloads, missing, nodes, standby };
}
