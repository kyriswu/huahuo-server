import { useEffect, useState } from 'react';
import { Alert, Button, Radio } from 'antd';
import type { AcsComputeStatus, ComputeStatus } from '../../src/contracts/compute-status';
import { AdminApiError, adminRequest } from './session';
import { CopyValue, SaveBar } from './ui';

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

type Policy = 'gpu-first' | 'ack-cpu';
type PolicyControl = {
  current: Policy;
  editable: boolean;
  revision: number;
  updatedAt: string;
  save: (value: Policy) => Promise<void>;
};
type ComputeReport = { snapshot: ComputeStatus | null; gpu?: AcsComputeStatus; gpuUnavailable?: boolean; ackUnavailable?: boolean };

function PolicyEditor({ policy, available }: { policy: PolicyControl; available: boolean }) {
  const [draft, setDraft] = useState<Policy>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const [saved, setSaved] = useState(false);
  const dirty = draft !== undefined && draft !== policy.current;
  const current = policy.current === 'gpu-first' ? 'GPU 优先' : '仅用 ACK CPU';
  async function save() {
    if (!draft || !dirty || saving || !available) return;
    setSaving(true);
    setError(undefined);
    try {
      await policy.save(draft);
      setDraft(undefined);
      setSaved(true);
    } catch (cause) {
      const code = cause instanceof AdminApiError ? cause.code : undefined;
      setError(code === 'CONFIGURATION_CONFLICT' ? '其他管理员已更新配置，请刷新配置后重新选择。'
        : code === 'ASR_DUAL_COMPUTE_UNAVAILABLE' ? '暂时无法确认两种算力配置，请等待 Worker 上报后重试。'
          : cause instanceof AdminApiError && cause.status === 403 ? '当前账号无权修改策略，请核对登录状态。'
            : '未能确认保存结果，请刷新配置后核对。');
    } finally { setSaving(false); }
  }
  return <div className="asr-policy">
    <div className="asr-policy-controls">
      <span id="asr-policy-label" className="font-medium">新任务调度</span>
      {policy.editable ? <>
        <Radio.Group value={draft ?? policy.current} aria-labelledby="asr-policy-label" disabled={saving || !available}
          onChange={event => { setDraft(event.target.value); setSaved(false); setError(undefined); }}>
          <Radio value="gpu-first">GPU 优先</Radio>
          <Radio value="ack-cpu">仅用 ACK CPU</Radio>
        </Radio.Group>
      </> : <strong>{current}</strong>}
      <span className="configuration-meta" role="status">
        {dirty ? '尚未保存，当前策略为「' + current + '」' : saved ? '已保存「' + current + '」' : ''}
      </span>
    </div>
    <p className="configuration-help">
      {(draft ?? policy.current) === 'gpu-first'
        ? '扩容优先申请 ACS GPU，GPU 缺货时可由已配置的 CPU 算力接管。'
        : '直接使用现有 ACK CPU 节点池，跳过 GPU 申请。'}
      已排队和执行中的转写沿用原策略。
    </p>
    {error && <Alert type="error" showIcon title={error} />}
    {policy.editable && <SaveBar meta={<>上次保存 <time dateTime={policy.updatedAt}>{new Date(policy.updatedAt).toLocaleTimeString('zh-CN', {
      timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hour12: false,
    })}</time> · 配置版本 v{policy.revision}</>}>
      <Button disabled={!dirty || saving} onClick={() => {
        setDraft(undefined);
        setSaved(false);
        setError(undefined);
      }}>重置</Button>
      <Button type="primary" disabled={!dirty || !available} loading={saving} onClick={save}>保存策略</Button>
    </SaveBar>}
  </div>;
}

const gpuCopy = {
  standby: ['待命', '当前没有分配给转写任务的 ACS 实例。'],
  provisioning: ['申请中', '正在申请算力或等待转写服务就绪。'],
  working: ['处理中', '在途任务包括提交、转写和结果确认。'],
  idle: ['空闲待回收', '本轮任务已结束，等待回收算力。'],
  releasing: ['回收中', '正在释放本轮 ACS 实例。'],
} satisfies Record<AcsComputeStatus['state'], [string, string]>;

function GpuPanel({ gpu, policy }: { gpu?: AcsComputeStatus; policy?: PolicyControl }) {
  const [label, detail] = gpu ? gpuCopy[gpu.state] : ['状态暂不可用', '未收到有效的 ACS 状态上报，页面会自动重试。'];
  return <div className="asr-overview">
    <section className="surface compute-panel" aria-labelledby="asr-gpu-title">
      <header className="surface-heading configuration-heading">
        <h2 id="asr-gpu-title">ASR 语音转写 · ACS</h2>
        <span className="configuration-status" data-state={gpu ? activityTone[gpu.state] : 'failed'} role="status">{label}</span>
      </header>
      {gpu && <dl className="asr-compute-details compute-metrics">
        <div><dt>等候空闲实例</dt><dd>{gpu.queued}</dd></div>
        <div><dt>在途任务</dt><dd>{gpu.active}</dd></div>
        <div><dt>回收中的实例组</dt><dd>{gpu.releasing}</dd></div>
        <div><dt>观测时间</dt><dd className="compute-time"><StatusTime value={gpu.observedAt} /></dd></div>
      </dl>}
      {policy && gpu?.ackFallback !== false && <PolicyEditor policy={policy} available={Boolean(gpu?.ackFallback)} />}
      <p className="configuration-help compute-note">{detail}</p>
    </section>
    {gpu && <section className="surface compute-panel" aria-labelledby="gpu-details-title">
      <header className="surface-heading configuration-heading">
        <h2 id="gpu-details-title">ACS 算力</h2>
      </header>
      <dl className="compute-facts">
        <div><dt>候选 GPU 型号</dt><dd>{gpu.models.join('、')}</dd></div>
        <div><dt>各批候选数量</dt><dd>{Array.from({ length: Math.ceil(gpu.candidateCount / gpu.batchSize) },
          (_, index) => Math.min(gpu.batchSize, gpu.candidateCount - index * gpu.batchSize)).join(' / ')}</dd></div>
        <div><dt>命名空间</dt><dd><CopyValue value={gpu.namespace} /></dd></div>
        <div><dt>每批调度等待</dt><dd>{gpu.scheduleTimeoutSeconds} 秒</dd></div>
        <div><dt>启动上限</dt><dd>{gpu.startupTimeoutSeconds} 秒</dd></div>
         <div><dt>空闲回收</dt><dd>{gpu.idleMs / 1000} 秒</dd></div>
        <div><dt>空闲回收</dt><dd>{gpu.idleMs / 1000} 秒</dd></div>
      </dl>
    </section>}
  </div>;
}

export function ComputeStatusPanel({ workload, onSessionExpired, policy }: {
  workload: Workload; onSessionExpired?: () => void; policy?: PolicyControl;
}) {
  const [report, setReport] = useState<ComputeReport>();
  const [hasGpu, setHasGpu] = useState(false);
  const snapshot = report?.snapshot;
  const [unavailable, setUnavailable] = useState(false);
  const isDocument = workload === 'document-parser';
  const titleId = `${workload}-compute-title`;
  const action = isDocument ? '解析' : '转写';

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const result = await adminRequest<ComputeReport>(`${workload}/compute-status`, { signal: controller.signal });
        if (controller.signal.aborted) return;
        setReport(result);
        if (result.gpu || result.gpuUnavailable) setHasGpu(true);
        setUnavailable(false);
      } catch (error) {
        if (controller.signal.aborted) return;
        if (error instanceof AdminApiError && error.status === 401) {
          onSessionExpired?.();
          return;
        }
        setUnavailable(true);
      }
      if (workload === 'asr') timer = setTimeout(refresh, 5000);
    }
    void refresh();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [workload, onSessionExpired]);

  const gpu = unavailable ? undefined : report?.gpu;
  const showGpu = !isDocument && (hasGpu || policy?.current === 'ack-cpu');
  const ackUnavailable = unavailable || report?.ackUnavailable;
  const status = ackUnavailable ? null : snapshot;
  const [label, detail] = status ? statusCopy[status.state]
    : ackUnavailable ? ['状态暂不可用', isDocument
      ? '暂时无法读取解析 Worker 的状态，请点击「刷新配置」重试。'
      : '暂时无法读取转写 Worker 的状态，页面会自动重试。']
      : snapshot === undefined ? ['正在读取状态', `正在查询${action} Worker 的最新上报。`]
        : ['暂无运行信息', `${action} Worker 尚无近期状态上报。`];
  const workloadDetail = isDocument && status ? documentStatusDetail[status.state] ?? detail
    : showGpu && status?.state === 'standby' ? '当前没有等待或在途的 CPU 转写任务。' : detail;
  const tone = status ? activityTone[status.state] : ackUnavailable ? 'failed' : undefined;

  const gpuPanel = showGpu ? <GpuPanel gpu={gpu} policy={policy} /> : null;
  if (gpu && !gpu.ackFallback) return gpuPanel;
  return <>
    {gpuPanel}
    <section className="surface compute-panel" aria-labelledby={titleId}>
      <header className="surface-heading configuration-heading">
        <h2 id={titleId}>{isDocument ? '文档解析' : showGpu ? 'ASR 语音转写 · ACK CPU' : 'ASR 语音转写'}</h2>
        <span className="configuration-status configuration-meta" data-state={tone} role="status">{label}</span>
      </header>
      {status && <>
        <dl className="asr-compute-details compute-metrics">
          <div><dt>实际 / 期望节点</dt><dd>{status.nodes ? `${status.nodes.actual} / ${status.nodes.desired}` : '待确认'}</dd></div>
          <div><dt>排队任务</dt><dd>{status.queued}</dd></div>
          <div><dt>在途任务</dt><dd>{status.active}</dd></div>
          <div><dt>观测时间</dt><dd className="compute-time"><StatusTime value={status.observedAt} /></dd></div>
        </dl>
        <dl className="asr-compute-target compute-target">
          <div><dt>算力来源</dt><dd>ACK 按需节点池 · {status.target.device.toUpperCase()}</dd></div>
          <div><dt>区域</dt><dd>{status.target.regionId}</dd></div>
          <div><dt>集群</dt><dd><CopyValue value={status.target.clusterId} /></dd></div>
          <div><dt>节点池</dt><dd>{status.target.name && <span className="block">{status.target.name}</span>}<CopyValue value={status.target.nodePoolId} /></dd></div>
          {status.submissionSlots !== null && <div><dt>{action}并发上限</dt><dd>{status.submissionSlots}</dd></div>}
          {status.releaseEligibleAt !== null && <div><dt>最早可回收</dt><dd><StatusTime value={status.releaseEligibleAt} /></dd></div>}
        </dl>
      </>}
      <p className="configuration-help compute-note">{workloadDetail}</p>
    </section>
  </>;
}
