import { Alert, Button, Descriptions, Table, type TableProps } from 'antd';
import { useState } from 'react';
import type { WorkloadPod, WorkloadPodList } from '../../src/contracts/workload-pods';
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

function PodResource({ resource, format }: { resource: WorkloadPod['cpu']; format: (value: number) => string }) {
  const amount = (value: number | null) => value === null ? '—' : format(value);
  return <div className="pod-resource">
    <span>使用 {resource.used === null ? '暂无数据' : format(resource.used)}</span>
    <small>申请 {amount(resource.requested)}</small>
    <small>上限 {amount(resource.limit)}</small>
  </div>;
}

const columns: NonNullable<TableProps<WorkloadPod>['columns']> = [
  { title: 'Pod ID', width: 150, className: 'asr-log-id', key: 'pod', render: (_, pod) => <PodName name={pod.name} /> },
  { title: '调度节点', width: 160, className: 'asr-log-id', key: 'node',
    render: (_, pod) => pod.nodeName ? <PodName name={pod.nodeName} /> : '—' },
  { title: '节点池', width: 150, className: 'asr-log-id', key: 'pool',
    render: (_, pod) => pod.poolId ? <PodName name={pod.poolId} /> : '—' },
  { title: '调度状态', width: 104, key: 'status', render: (_, pod) =>
    <Pill tone={states[pod.state].tone}>{states[pod.state].label}</Pill> },
  { title: 'CPU', width: 128, key: 'cpu', render: (_, pod) => <PodResource resource={pod.cpu} format={formatCpu} /> },
  { title: '内存', width: 128, key: 'memory', render: (_, pod) => <PodResource resource={pod.memory} format={formatMemory} /> },
  { title: '显存', width: 100, key: 'gpu', render: (_, pod) => pod.gpu ? '暂无数据' : '无 GPU' },
  { title: '创建时间', width: 160, key: 'created', dataIndex: 'createdAt', render: formatTime },
  { title: '就绪时间', width: 160, dataIndex: 'readyAt', render: formatTime },
];

export function WorkloadPodTable({ snapshot: { data, error, loading }, workload }: {
  snapshot: ReturnType<typeof useAdminRead<WorkloadPodList>>;
  workload: '文档解析' | '语音转写 CPU';
}) {
  const busy = loading ?? (!data && !error);
  const unavailable = data?.status === 'unconfigured' ? `当前环境尚未配置${workload} Pod 的读取权限。`
    : data?.status === 'unavailable' || error ? `暂时无法读取${workload} Pod，请刷新重试。` : null;

  if (unavailable) return <Alert type="warning" showIcon title={unavailable} />;
  const hidden = workload === '语音转写 CPU' ? ['gpu', 'created'] : ['node'];
  return <Table rowKey="name" columns={columns.filter(column => !hidden.includes(String(column.key)))}
    size="small" tableLayout="fixed" scroll={{ x: 1080 }} loading={busy}
    dataSource={data?.items ?? []} pagination={false} locale={{ emptyText: `当前没有${workload} Pod` }}
    expandable={{ expandedRowRender: pod =>
      <Descriptions column={1} size="small" items={[
        { key: 'pod', label: 'Pod ID', children: <CopyValue value={pod.name} /> },
        { key: 'created', label: '创建时间', children: formatTime(pod.createdAt) },
        { key: 'scheduled', label: '调度时间', children: formatTime(pod.scheduledAt) },
        { key: 'reason', label: '状态原因', children: pod.reason ?? '—' },
      ]} />,
    }} />;
}

export function DocumentParsePods({ onSessionExpired }: { onSessionExpired: () => void }) {
  const [revision, reload] = useState(0);
  const snapshot = useAdminRead<WorkloadPodList>('document-parser/pods', revision, onSessionExpired);
  return <section className="asr-log-page" aria-labelledby="document-pods-title">
    <header className="page-heading">
      <h1 className="page-title" id="document-pods-title">Pod 调度</h1>
      <Button loading={snapshot.loading} onClick={() => reload(value => value + 1)}>刷新</Button>
    </header>
    <WorkloadPodTable workload="文档解析" snapshot={snapshot} />
  </section>;
}
