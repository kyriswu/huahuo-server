import type { AppConfig } from '../../config/config.js';
import { defaultRagQueryLimits } from '../rag/query-budget.js';
import { DISPATCH_BATCH_SIZE, MAX_EXTRA_DELIVERIES, EXTRA_DISPATCH_BUDGET_MS } from '../tasks/task-policy.js';

export interface CapacityBoundary {
  id: string;
  label: string;
  scope: string;
  value: string;
  source: string;
  effect: string;
  destination?: 'nodes' | 'deployment';
}

export interface DatabaseConnectionCapacity {
  maximum: number;
  superuserReserved: number;
  reserved: number;
  connected: number;
}

/** Deployment and internal ceilings that are not live runtime-setting fields. */
export function capacityBoundaries(config: AppConfig, database?: DatabaseConnectionCapacity): CapacityBoundary[] {
  const rag = defaultRagQueryLimits;
  const document = config.processingNodes.enabled ? config.processingNodes.documentAck : undefined;
  return [
    {
      id: 'database-server', label: 'PostgreSQL 实例连接预算', scope: '全数据库实例共享',
      value: database
        ? `普通连接 ${Math.max(0,database.maximum-database.superuserReserved-database.reserved)} / 总额度 ${database.maximum}；当前客户端连接 ${database.connected}`
        : '实例连接额度暂不可读取',
      source: 'max_connections / 保留连接参数',
      effect: '实例级额度由数据库维护；各服务连接池总预算还需容纳维护及滚动发布连接。',
    },
    {
      id: 'database-pool', label: 'PostgreSQL 连接池', scope: '每个 Server 进程',
      value: `本 Admin ${config.poolMax}；部署模板 API / Worker 10、Scheduler 3、Admin 5`,
      source: 'DATABASE_POOL_MAX（1–30）', effect: '按角色调整部署配置并重启；库连接额度决定连接池总预算。',
      destination: 'deployment',
    },
    {
      id: 'scheduler-dispatch', label: 'Scheduler 每轮派发预算', scope: '每个 Scheduler 进程',
      value: `${DISPATCH_BATCH_SIZE} 次初始派发 + 最多 ${MAX_EXTRA_DELIVERIES} 次额外派发`,
      source: '任务调度器', effect: `额外派发预算 ${EXTRA_DISPATCH_BUDGET_MS} 毫秒；扫描间隔可在线配置。`,
    },
    {
      id: 'rag-admission', label: 'RAG 请求准入', scope: '每个 API 进程',
      value: `${rag.active} 个在途 / ${rag.queued} 个等待；每用户 ${rag.perUserActive} / ${rag.perUserQueued}`,
      source: 'RAG 请求保护', effect: '限制同一进程和账号的并行请求，保持现有排队与超时预算。',
    },
    {
      id: 'rag-embedding', label: 'RAG 查询 Embedding', scope: '每个 API 进程',
      value: `${rag.embeddingConcurrency} 次`, source: 'RAG 请求保护',
      effect: '限制查询向量模型的在途请求。',
    },
    {
      id: 'rag-origin', label: 'RAG 正文回源 / 图片预览', scope: '每个 API 进程',
      value: `${rag.originConcurrency} 次回源 / ${Math.min(rag.previewConcurrency, Math.max(1, rag.originConcurrency - 1))} 次预览`,
      source: 'RAG 请求保护', effect: '限制正文和图片回源，给必要的正文读取保留容量。',
    },
    {
      id: 'rag-rerank', label: 'RAG 重排请求', scope: '每个 API 进程',
      value: `${rag.rerankConcurrency} 次`, source: 'RAG 请求保护', effect: '重排请求受在途上限及等待预算控制。',
    },
    {
      id: 'graph-read', label: '图谱查询', scope: '每个 API 进程',
      value: '图谱共用 API 主连接池的一半（至少 1），全景占图谱额度的三分之二（至少 1）；模板连接池 10 时共 5 个，全景最多 3 个',
      source: '图谱查询保护', effect: '每账号最多 2 个图谱查询、1 个全景查询在途。局部等待 250 毫秒，全景等待 2.5 秒。',
    },
    {
      id: 'graph-db', label: '图谱后台数据库连接', scope: '每个建图 Worker',
      value: 'Worker 主池、启动时建图并发、4 三者的最小值',
      source: '图谱专用连接池', effect: '限制短数据库操作；建图等待模型时释放连接。',
      destination: 'deployment',
    },
    {
      id: 'graph-vector', label: '图谱向量索引', scope: '每个建图 Worker',
      value: '2 次 Manticore 操作', source: '图谱索引保护', effect: '限制后台向量读写操作。',
    },
    {
      id: 'document-ack', label: 'ACK 文档解析节点', scope: '每个已配置解析端点',
      value: document ? `${document.concurrency} 个任务 / 端点，${document.maxNodes} 个配置端点` : 'ACK 文档池未启用',
      source: 'PROCESSING_NODE_DOCUMENT_ACK_CONCURRENCY（1–16）/ ENDPOINTS',
      effect: '实际可用并发取决于已就绪端点；容量改变需按部署流程排空并更新。',
      destination: 'nodes',
    },
    {
      id: 'processing-node', label: '登记的处理节点', scope: '每个节点，跨 Worker 共享',
      value: '各节点当前额度见处理节点配置（1–16）', source: '处理节点配置',
      effect: '排空节点已分配任务后按现有节点编辑流程保存。',
      destination: 'nodes',
    },
    {
      id: 'asr-cpu', label: 'FunASR CPU 提交上限', scope: '共享 CPU 节点池',
      value: '按服务就绪探测的容量，部署可设置 1–32 的提交上限',
      source: 'FUNASR_ACK_SUBMISSION_CONCURRENCY', effect: '实际可用额度在处理节点状态中显示，部署变更后生效。',
      destination: 'nodes',
    },
    {
      id: 'asr-gpu', label: 'FunASR ACS 算力池', scope: '共享 GPU/备用算力池',
      value: '部署可配置 1–5 个算力 Pod', source: 'FUNASR_COMPUTE_MAX_PODS / FUNASR_COMPUTE_CANDIDATES_JSON',
      effect: '候选机型可配置主机资源、推理实例、CPU 线程和 Nano 合批。实际接单容量取已就绪服务上报值。',
      destination: 'nodes',
    },
    {
      id: 'voiceprint-inference', label: '声纹推理服务', scope: '每个声纹推理进程',
      value: '每进程 1 次推理，服务镜像每 Pod 启动 2 个进程',
      source: '声纹推理服务部署', effect: '实际容量还取决于 Pod 数和推理负载；派发限额由共享反馈保护。',
    },
  ];
}
