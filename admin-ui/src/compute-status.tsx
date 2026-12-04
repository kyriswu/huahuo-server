import { useEffect, useState } from 'react';
import type { ComputeStatus } from '../../src/contracts/compute-status';
import { AdminApiError, adminRequest } from './session';

const statusCopy = {
  standby: ['待命', '当前没有等待或在途转写。任务到达后会自动申请节点。'],
  waiting_for_capacity: ['等待算力', 'Worker 将继续检查节点池并按需申请算力。'],
  request_unconfirmed: ['申请结果待确认', 'Worker 将继续查询节点池，确认本次申请是否生效。'],
  provisioning: ['节点申请中', '等待节点加入 Kubernetes 并完成调度。'],
  warming_up: ['服务启动中', '节点已到位，等待 FunASR 模型就绪。'],
  startup_timeout: ['启动超时', '节点或服务未在预期时间内就绪。排队任务已保留。'],
  ready: ['服务就绪', 'FunASR 已可接收转写任务。'],
  working: ['处理中', '在途任务包括提交、转写和结果确认。'],
  idle: ['空闲待回收', '当前没有等待或在途任务。空闲窗口结束后会申请回收。'],
  releasing: ['回收中', '等待节点池缩容完成。新任务到达后会排队。'],
  release_timeout: ['回收超时', '节点池未在预期时间内归零。Worker 将继续查询。'],
  observation_unavailable: ['节点状态暂不可用', 'Worker 暂时无法读取 ACK 节点池状态。'],
} satisfies Record<ComputeStatus['state'], [string, string]>;

const activityTone: Partial<Record<ComputeStatus['state'], string>> = {
  request_unconfirmed: 'starting', provisioning: 'starting', warming_up: 'starting',
  ready: 'online', working: 'online', idle: 'online', releasing: 'stopping',
  startup_timeout: 'failed', release_timeout: 'failed', observation_unavailable: 'failed',
};

const documentStatusDetail: Partial<Record<ComputeStatus['state'], string>> = {
  standby: '当前没有等待或在途的文档解析任务。任务到达后会自动申请节点。',
  warming_up: '节点已到位，等待 Docling 解析服务就绪。',
  ready: 'Docling 已可接收文档解析任务。',
  working: '在途任务包括提交、解析和结果领取。',
};

function StatusTime({ value }: { value: number }) {
  const date = new Date(value);
  return <time dateTime={date.toISOString()}>{date.toLocaleString('zh-CN', { hour12: false })}</time>;
}

type Workload = 'asr' | 'document-parser';

export function ComputeStatusPanel({ workload, onSessionExpired }: { workload: Workload; onSessionExpired?: () => void }) {
  const [snapshot, setSnapshot] = useState<ComputeStatus | null>();
  const [unavailable, setUnavailable] = useState(false);
  const isDocument = workload === 'document-parser';
  const titleId = `${workload}-compute-title`;
  const action = isDocument ? '解析' : '转写';

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const result = await adminRequest<{ snapshot: ComputeStatus | null }>(`${workload}/compute-status`, { signal: controller.signal });
        if (controller.signal.aborted) return;
        setSnapshot(result.snapshot);
        setUnavailable(false);
      } catch (error) {
        if (controller.signal.aborted) return;
        if (error instanceof AdminApiError && error.status === 401) {
          onSessionExpired?.();
          return;
        }
        setUnavailable(true);
      }
      timer = setTimeout(refresh, 5000);
    }
    void refresh();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [workload, onSessionExpired]);

  const status = unavailable ? null : snapshot;
  const [label, detail] = status ? statusCopy[status.state]
    : unavailable ? ['状态暂不可用', `暂时无法读取${action} Worker 的状态，页面会自动重试。`]
      : snapshot === undefined ? ['正在读取状态', `正在查询${action} Worker 的最新上报。`]
        : ['暂无运行信息', `${action} Worker 尚无近期状态上报。`];
  const workloadDetail = isDocument && status ? documentStatusDetail[status.state] ?? detail : detail;
  const tone = status ? activityTone[status.state] : unavailable ? 'failed' : undefined;

  return (
    <section className="surface" aria-labelledby={titleId}>
      <header className="surface-heading configuration-heading">
        <h2 id={titleId}>{isDocument ? '文档解析' : 'ASR 语音转写'}</h2>
        <span className="configuration-status configuration-meta" data-state={tone} role="status">{label}</span>
      </header>
      <div className="configuration-body">
        <p className="configuration-help">{workloadDetail}</p>
        {status && <>
          <dl className="asr-compute-details">
            <div><dt>算力来源</dt><dd>ACK 按需节点池 · {status.target.device.toUpperCase()}</dd></div>
            <div><dt>排队任务</dt><dd>{status.queued}</dd></div>
            <div><dt>在途任务</dt><dd>{status.active}</dd></div>
            <div><dt>实际 / 期望节点</dt><dd>{status.nodes ? `${status.nodes.actual} / ${status.nodes.desired}` : '待确认'}</dd></div>
            {status.submissionSlots !== null && <div><dt>{action}并发上限</dt><dd>{status.submissionSlots}</dd></div>}
            {status.releaseEligibleAt !== null && <div><dt>最早可回收</dt><dd><StatusTime value={status.releaseEligibleAt} /></dd></div>}
          </dl>
          <dl className="asr-compute-target">
            <div><dt>区域</dt><dd>{status.target.regionId}</dd></div>
            <div><dt>集群</dt><dd><code>{status.target.clusterId}</code></dd></div>
            <div><dt>节点池</dt><dd>{status.target.name && <span className="block">{status.target.name}</span>}<code>{status.target.nodePoolId}</code></dd></div>
            <div><dt>观测时间</dt><dd><StatusTime value={status.observedAt} /></dd></div>
          </dl>
        </>}
      </div>
    </section>
  );
}
