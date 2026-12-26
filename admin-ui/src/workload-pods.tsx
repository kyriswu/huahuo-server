import { Alert, Button, Descriptions, Table, type TableProps } from 'antd';
import { useEffect, useState } from 'react';
import type { WorkloadPod, WorkloadPodHistoryList, WorkloadPodList } from '../../src/contracts/workload-pods';
import { useAdminRead } from './session';
import { CopyValue, Pill, PodName } from './ui';

const states = {
  pending: { label: '待调度', tone: 'warning' },
  starting: { label: '启动中', tone: 'warning' },
  ready: { label: '已就绪', tone: 'success' },
  terminating: { label: '终止中', tone: 'warning' },
  failed: { label: '异常退出', tone: 'danger' },
  completed: { label: '已完成', tone: 'neutral' },
  unknown: { label: '状态未知', tone: 'neutral' },
} as const;
const dateFormat = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'medium', hour12: false,
});
const formatTime = (value: string | null) => value
  ? <time dateTime={value}>{dateFormat.format(new Date(value))}</time> : '—';

function formatCpu(cores: number) {
  return cores > 0 && cores < 0.001 ? '<0.001 核' : `${Number(cores.toFixed(3))} 核`;
}

function formatMemory(bytes: number) {
  if (bytes >= 2 ** 30) return `${Number((bytes / 2 ** 30).toFixed(1))} GiB`;
  if (bytes > 0 && bytes < 2 ** 20) return '<1 MiB';
  return `${Math.round(bytes / 2 ** 20)} MiB`;
}

type PodRow = WorkloadPod & { uid?: string; endedAt?: string };
type PodWorkload = '文档解析' | '语音转写 CPU';

export function usePodRefresh() {
  const [revision, reload] = useState(0);
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (!document.hidden) reload(value => value + 1);
    }, 30_000);
    return () => window.clearInterval(timer);
  }, []);
  return [revision, reload] as const;
}

function PodResource({ resource, format, historical, allocated }: {
  resource: WorkloadPod['cpu']; format: (value: number) => string; historical: boolean; allocated: boolean;
}) {
  const amount = (value: number | null) => value === null ? '—' : format(value);
  return <div className="pod-resource">
    {!historical && <span>{allocated ? '使用 ' + (resource.used === null ? '暂无数据' : format(resource.used)) : '未分配节点'}</span>}
    <small>申请 {amount(resource.requested)}</small>
    <small>上限 {amount(resource.limit)}</small>
  </div>;
}

const columns: NonNullable<TableProps<PodRow>['columns']> = [
  { title: 'Pod ID', width: 150, className: 'asr-log-id', key: 'pod', render: (_, pod) => <PodName name={pod.name} /> },
  { title: '调度节点', width: 160, className: 'asr-log-id', key: 'node',
    render: (_, pod) => pod.nodeName ? <PodName name={pod.nodeName} /> : '未分配' },
  { title: '节点池', width: 150, className: 'asr-log-id', key: 'pool',
    render: (_, pod) => pod.poolId ? <PodName name={pod.poolId} /> : '—' },
  { title: '调度状态', width: 104, key: 'status', render: (_, pod) =>
    pod.endedAt && pod.state !== 'failed' && pod.state !== 'completed' ? <Pill>已离场</Pill>
      : <Pill tone={states[pod.state].tone}>{states[pod.state].label}</Pill> },
  { title: '算力', width: 78, key: 'compute', render: (_, pod) => pod.gpu ? 'GPU' : 'CPU' },
  { title: 'CPU', width: 128, key: 'cpu', render: (_, pod) => <PodResource resource={pod.cpu} format={formatCpu} historical={Boolean(pod.endedAt)} allocated={Boolean(pod.nodeName)} /> },
  { title: '内存', width: 128, key: 'memory', render: (_, pod) => <PodResource resource={pod.memory} format={formatMemory} historical={Boolean(pod.endedAt)} allocated={Boolean(pod.nodeName)} /> },
  { title: '显存', width: 100, key: 'gpu', render: (_, pod) => pod.gpu ? '暂无数据' : '无 GPU' },
  { title: '创建时间', width: 160, key: 'created', dataIndex: 'createdAt', render: formatTime },
  { title: '就绪时间', width: 160, dataIndex: 'readyAt', render: formatTime },
  { title: '确认结束', width: 160, key: 'ended', dataIndex: 'endedAt', render: formatTime },
];

function PodTable({ items, loading, workload, history = false }: {
  items: PodRow[]; loading?: boolean; workload: PodWorkload; history?: boolean;
}) {
  const hidden = workload === '语音转写 CPU' ? ['gpu', 'created'] : ['compute'];
  if (!history) hidden.push('ended');
  return <Table rowKey={pod => pod.uid ?? pod.name} columns={columns.filter(column => !hidden.includes(String(column.key)))}
    size="small" tableLayout="fixed" scroll={{ x: (history ? 1240 : 1080) + (workload === '文档解析' ? 160 : 0) }} loading={loading}
    dataSource={items} pagination={false} locale={{ emptyText: history ? '暂无已记录的历史 Pod' : `当前没有${workload} Pod` }}
    expandable={{ expandedRowRender: pod =>
      <Descriptions column={1} size="small" items={[
        { key: 'pod', label: 'Pod ID', children: <CopyValue value={pod.name} /> },
        { key: 'created', label: '创建时间', children: formatTime(pod.createdAt) },
        { key: 'scheduled', label: '调度时间', children: formatTime(pod.scheduledAt) },
        { key: 'reason', label: '状态原因', children: pod.reason ?? '—' },
      ]} />,
    }} />;
}

export function WorkloadPodTable({ snapshot: { data, error, loading }, workload }: {
  snapshot: ReturnType<typeof useAdminRead<WorkloadPodList>>;
  workload: PodWorkload;
}) {
  const unavailable = data?.status === 'unconfigured' ? `当前环境尚未配置${workload} Pod 的读取权限。`
    : data?.status === 'unavailable' || error ? `暂时无法读取${workload} Pod，请刷新重试。` : null;

  if (unavailable) return <Alert type="warning" showIcon title={unavailable} />;
  const active = (data?.items ?? []).filter(pod => pod.state !== 'failed' && pod.state !== 'completed');
  const boundNodes = new Set(active.flatMap(pod => pod.nodeName ? [pod.nodeName] : [])).size;
  const unassigned = active.filter(pod => !pod.nodeName).length;
  return <div className="grid gap-3">
    {data?.status === 'available' && <p className="text-sm text-console-muted">
      Pod 已绑定节点 {boundNodes} 台 · 未分配节点的 Pod {unassigned} 个
      {unassigned > 0 && '（仅有资源申请，尚未分配机器）'}
    </p>}
    <PodTable workload={workload} items={active} loading={loading ?? !data} />
  </div>;
}

export function WorkloadPodHistoryTable({ history: { data, error, loading }, workload }: {
  history: ReturnType<typeof useAdminRead<WorkloadPodHistoryList>>;
  workload: PodWorkload;
}) {
  if (error) return <Alert type="error" showIcon title={error} />;
  return <PodTable workload={workload} items={data?.items ?? []} loading={loading ?? !data} history />;
}

export function DocumentParsePods({ onSessionExpired }: { onSessionExpired: () => void }) {
  const [revision, reload] = usePodRefresh();
  const snapshot = useAdminRead<WorkloadPodList>('document-parser/pods', revision, onSessionExpired, true);
  const history = useAdminRead<WorkloadPodHistoryList>('document-parser/pods/history', revision, onSessionExpired, true);
  return <section className="asr-log-page" aria-labelledby="document-pods-title">
    <header className="page-heading">
      <h1 className="page-title" id="document-pods-title">Pod 调度</h1>
      <Button loading={snapshot.loading || history.loading} onClick={() => reload(value => value + 1)}>刷新</Button>
    </header>
    <h2 className="font-semibold">当前 Pod</h2>
    <WorkloadPodTable workload="文档解析" snapshot={snapshot} />
    <h2 className="font-semibold">历史 Pod（近 30 天，最多 100 条）</h2>
    <WorkloadPodHistoryTable workload="文档解析" history={history} />
  </section>;
}
