import { Alert, Button, Descriptions, Drawer, Form, Input, Select, Space, Table, type TableProps } from 'antd';
import { useState } from 'react';
import type { AsrLog, AsrLogPage, AsrStartup, AsrStartupPage, AsrSummary } from '../../src/contracts/asr-transcription-logs';
import type { WorkloadPodHistoryList, WorkloadPodList } from '../../src/contracts/workload-pods';
import { useAdminRead } from './session';
import { CopyValue, Pill, PodName } from './ui';
import { usePodRefresh, WorkloadPodHistoryTable, WorkloadPodTable } from './workload-pods';

const states = {
  succeeded: {label:'成功',tone:'success'},
  failed: {label:'失败',tone:'danger'},
  cancelled: {label:'取消',tone:'neutral'},
} as const;
const sources = {asset:'音频资产',video:'视频音轨',link:'链接音频'};
const dateFormat = new Intl.DateTimeFormat('zh-CN', {
  timeZone:'Asia/Shanghai',dateStyle:'short',timeStyle:'medium',hour12:false,
});
const time = (value: string | null) => value ? <time dateTime={value}>{dateFormat.format(new Date(value))}</time> : '—';
const duration = (milliseconds: number | null) => {
  if (milliseconds === null) return '—';
  const seconds = milliseconds / 1000;
  if (seconds < 60) return `${Number(seconds.toFixed(2))} 秒`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes} 分 ${Math.floor(seconds % 60)} 秒`;
};
const code = (value: string | null) => value ? <CopyValue value={value} /> : '—';
const shortId = (value: string | null) => {
  if (!value) return '—';
  const displayValue = value.length > 9 ? `${value.slice(0, 4)}…${value.slice(-4)}` : value;
  return <CopyValue value={value} displayValue={displayValue} />;
};
const taskStatus = (state: AsrLog['state']) => <Pill tone={states[state].tone}>{states[state].label}</Pill>;

function compute(provider: string | null, device: string | null, qos: string | null) {
  if (provider === 'tianlai') return '腾讯天籁';
  const name = provider === 'ack-cpu' ? 'ACK' : provider === 'acs' ? 'ACS' : provider === 'fixed' ? '固定实例' : '';
  return [name,device === 'cuda:0' ? 'GPU' : device === 'cpu' ? 'CPU' : provider === 'acs' ? '算力未知' : '',
    qos === 'best-effort' ? 'BestEffort' : qos === 'default' ? 'Default' : ''].filter(Boolean).join(' ') || '—';
}

function Pager({back,next,loading}: {back?:()=>void;next?:()=>void;loading?:boolean}) {
  return <Space className="asr-log-pager">
    <Button disabled={!back||loading} onClick={back}>上一页</Button>
    <Button disabled={!next||loading} onClick={next}>下一页</Button>
  </Space>;
}

type LogCursor = NonNullable<AsrLogPage['nextCursor']>;
interface LogFilters {
  idKind?: 'userId'|'resourceId'|'taskId';
  id?: string;
  state?: AsrLog['state'];
  from?: string;
  to?: string;
}

function dateQuery(values: LogFilters) {
  const params = new URLSearchParams();
  if (values.from) params.set('from',new Date(values.from+'T00:00:00+08:00').toISOString());
  if (values.to) params.set('to',new Date(Date.parse(values.to+'T00:00:00+08:00')+86_400_000).toISOString());
  return params;
}

export function AsrTranscriptionLogs({onSessionExpired}: {onSessionExpired:()=>void}) {
  const [form] = Form.useForm<LogFilters>();
  const [filter,setFilter] = useState('');
  const [summaryQuery,setSummaryQuery] = useState<string|null>(null);
  const [summaryRevision,setSummaryRevision] = useState(0);
  const [revision,reload] = useState(0);
  const [cursors,setCursors] = useState<LogCursor[]>([]);
  const [selected,select] = useState<AsrLog>();
  const cursor = cursors.at(-1);
  const params = new URLSearchParams(filter);
  if (cursor) {
    params.set('before',cursor.finishedAt);
    params.set('beforeTaskId',cursor.taskId);
  }
  const page = useAdminRead<AsrLogPage>('asr/transcription-logs?'+params,revision,onSessionExpired);
  const summary = useAdminRead<AsrSummary>(summaryQuery,summaryRevision,onSessionExpired);
  const current = page.data?.items.find(item=>item.taskId===selected?.taskId) ?? selected;
  const columns = [
    {title:'完成时间',width:160,dataIndex:'finishedAt',render:time},
    {title:'状态',width:80,dataIndex:'state',render:taskStatus},
    {title:'资源 ID',width:128,className:'asr-log-id',key:'resource',render:(_,item) => shortId(item.sourceResourceId ?? item.resourceId)},
    {title:'用户 ID',width:128,className:'asr-log-id',dataIndex:'userId',render:shortId},
    {title:'音频时长',width:110,dataIndex:'audioDurationMs',render:duration},
    {title:'处理耗时',width:110,dataIndex:'processingMs',render:duration},
    {title:'总耗时',width:110,dataIndex:'elapsedMs',render:duration},
    {title:'',width:72,key:'details',render:(_,item) => <Button type="link" onClick={()=>select(item)}>详情</Button>},
  ] satisfies NonNullable<TableProps<AsrLog>['columns']>;

  function search(values: LogFilters) {
    const next = dateQuery(values);
    if (values.id?.trim()) next.set(values.idKind ?? 'resourceId',values.id.trim());
    if (values.state) next.set('state',values.state);
    setFilter(next.toString());
    setCursors([]);
    setSummaryQuery(null);
    reload(value=>value+1);
  }

  function aggregate() {
    const values = new URLSearchParams(filter);
    const range = new URLSearchParams();
    for (const key of ['from','to','userId']) {
      const value = values.get(key);
      if (value) range.set(key,value);
    }
    setSummaryQuery('asr/transcription-log-summary?'+range);
    setSummaryRevision(value=>value+1);
  }

  return <section className="asr-log-page" aria-labelledby="asr-logs-title">
    <header className="page-heading"><h1 className="page-title" id="asr-logs-title">语音转写</h1></header>
    <Form form={form} layout="vertical" className="asr-log-filters" initialValues={{idKind:'resourceId'}} onFinish={search}>
      <Form.Item name="idKind" label="查询字段"><Select options={[
        {label:'资源 ID',value:'resourceId'},{label:'用户 ID',value:'userId'},{label:'任务 ID',value:'taskId'},
      ]} /></Form.Item>
      <Form.Item name="id" label="ID"><Input maxLength={36} allowClear placeholder="完整 ID" /></Form.Item>
      <Form.Item name="state" label="状态"><Select allowClear placeholder="全部" options={
        Object.entries(states).map(([value,{label}])=>({value,label}))
      } /></Form.Item>
      <Form.Item name="from" label="开始日期"><Input type="date" /></Form.Item>
      <Form.Item name="to" label="结束日期"><Input type="date" /></Form.Item>
      <Space className="asr-log-actions">
        <Button type="primary" htmlType="submit">查询</Button>
        <Button onClick={()=>{form.resetFields();search({});}}>清空</Button>
        <Button onClick={aggregate} loading={summary.loading}>按日期汇总</Button>
      </Space>
    </Form>
    {summary.error && <Alert type="error" showIcon title={summary.error} />}
    {summary.data && <Alert type="info" showIcon title={valuesForSummary(summary.data)} description={
      <>{time(summary.data.from)} 至 {time(summary.data.to)} · 处理耗时已取得 {summary.data.knownProcessingTasks} 条</>
    } />}
    {page.error && <Alert type="error" showIcon title={page.error} />}
    <Table rowKey="taskId" size="small" columns={columns} scroll={{x:columns.reduce((width,column)=>width+column.width,0)}} loading={page.loading}
      dataSource={page.data?.items ?? []} pagination={false} locale={{emptyText:'暂无已结案的转写记录'}} />
    <Pager loading={page.loading} back={cursors.length ? ()=>setCursors(current=>current.slice(0,-1)) : undefined}
      next={page.data?.nextCursor ? ()=>setCursors([...cursors,page.data!.nextCursor!]) : undefined} />
    {current && <LogDetail item={current} onClose={()=>select(undefined)} />}
  </section>;
}

function valuesForSummary(totals: AsrSummary) {
  return `结案 ${totals.completedTasks} 条 · 成功 ${totals.successfulTasks} 条 · 成功音频 ${duration(totals.audioDurationMs)} · 处理 ${duration(totals.processingMs)}`;
}

function LogDetail({item,onClose}: {item:AsrLog;onClose:()=>void}) {
  const fields = [
    {label:'任务 ID',children:code(item.taskId)},{label:'用户 ID',children:code(item.userId)},
    {label:'资产 ID',children:code(item.assetId)},{label:'音频资源 ID',children:code(item.resourceId)},
    {label:'原始视频资源 ID',children:code(item.sourceResourceId)},{label:'来源',children:sources[item.sourceKind]},
    {label:'创建时间',children:time(item.createdAt)},{label:'算力接单时间',children:time(item.acceptedAt)},
    {label:'完成时间',children:time(item.finishedAt)},{label:'入队到接单',children:duration(item.waitToAcceptedMs)},
    {label:'算力',children:compute(item.computeProvider,item.computeDevice,item.computeQos)},
    {label:'算力分配 ID',children:code(item.allocationId)},{label:'提交次数',children:item.uploadAttempts},
    {label:'丢失后恢复',children:item.recovered ? '是' : '否'},
    {label:'结果交付',children:item.delivery==='callback' ? '回调' : item.delivery==='poll' ? '补查' : '—'},
    {label:'错误码',children:item.errorCode ?? '—'},
    ...(item.tianlaiErrorCode ? [{label:'天籁回退原因',children:code(item.tianlaiErrorCode)}] : []),
    {label:'追踪 ID',children:code(item.traceId)},
  ];
  return <Drawer title="转写详情" open onClose={onClose} size="min(640px, 100vw)">
    <Descriptions className="log-detail-fields" column={1} size="small" items={fields.map(field=>({...field,key:field.label}))} />
  </Drawer>;
}

const podColumns:TableProps<AsrStartup>['columns'] = [
  {title:'Pod ID',width:150,className:'asr-log-id',key:'pod',render:(_,item)=><PodName name={item.podName ?? item.allocationId} />},
  {title:'算力',width:140,key:'compute',render:(_,item)=>compute('acs',item.device,
    item.bestEffort===true ? 'best-effort' : item.bestEffort===false ? 'default' : null)},
  {title:'首次就绪时间',width:145,dataIndex:'readyAt',render:time},
  {title:'启动耗时',width:95,dataIndex:'startupMs',render:duration},
  {title:'容器到就绪',width:105,dataIndex:'containerStartupMs',render:duration},
  {title:'Pod 运行时长',width:110,dataIndex:'lifetimeMs',render:duration},
  {title:'已交付',width:76,dataIndex:'deliveredTasks'},
  {title:'状态',width:106,key:'status',render:(_,item)=>item.endReason==='abnormal'
    ? <Pill tone="danger">{item.endedAt || item.state==='released' ? '异常退出' : '异常回收中'}</Pill>
    : (item.endedAt || item.state==='released') ? <Pill>已回收</Pill>
      : item.state==='releasing' ? <Pill tone="warning">回收中</Pill> : <Pill tone="success">运行中</Pill>},
];

function AcsPodTable({ page, emptyText }: { page: ReturnType<typeof useAdminRead<AsrStartupPage>>; emptyText: string }) {
  if (page.error) return <Alert type="error" title={page.error} showIcon />;
  return <Table rowKey="allocationId" columns={podColumns} size="small" tableLayout="fixed" scroll={{x:960}} loading={page.loading}
    dataSource={page.data?.items ?? []} pagination={false} locale={{emptyText}}
    expandable={{expandedRowRender:item=>
      <Space orientation="vertical"><span>分配 ID {code(item.allocationId)}</span>
        <span>启动 {time(item.startedAt)}</span><span>确认结束 {time(item.endedAt)}</span></Space>}} />;
}

export function AsrPodScheduling({onSessionExpired}: {onSessionExpired:()=>void}) {
  const [days,setDays] = useState(7);
  const [revision,reload] = usePodRefresh();
  const [cursors,setCursors] = useState<NonNullable<AsrStartupPage['nextCursor']>[]>([]);
  const cursor = cursors.at(-1);
  const params = new URLSearchParams({days:String(days),scope:'history'});
  if (cursor) {
    params.set('before',cursor.readyAt);
    params.set('beforeAllocationId',cursor.allocationId);
  }
  const page = useAdminRead<AsrStartupPage>('asr/pod-startups?'+params,revision,onSessionExpired,true);
  const acsPods = useAdminRead<AsrStartupPage>('asr/pod-startups?scope=current',revision,onSessionExpired,true);
  const cpuPods = useAdminRead<WorkloadPodList>('asr/cpu-pods',revision,onSessionExpired,true);
  const cpuHistory = useAdminRead<WorkloadPodHistoryList>('asr/cpu-pods/history',revision,onSessionExpired,true);
  return <section className="asr-log-page" aria-labelledby="asr-pods-title">
    <header className="page-heading"><h1 className="page-title" id="asr-pods-title">Pod 调度</h1>
      <Button loading={Boolean(cpuPods.loading || acsPods.loading || cpuHistory.loading || page.loading)}
        onClick={()=>reload(value=>value+1)}>刷新</Button>
    </header>
    <h2 className="font-semibold">当前 ACS Pod</h2>
    <AcsPodTable page={acsPods} emptyText="当前没有已就绪的 ACS Pod" />
    <h2 className="font-semibold">当前 ACK CPU Pod</h2>
    <WorkloadPodTable workload="语音转写 CPU" snapshot={cpuPods} />
    <div className="page-heading">
      <h2 className="font-semibold">ACS Pod 历史</h2>
      <Select aria-label="ACS 历史时段" value={days} onChange={value=>{setDays(value);setCursors([]);}}
        options={[{value:1,label:'最近 24 小时'},{value:7,label:'最近 7 天'},{value:30,label:'最近 30 天'}]} />
    </div>
    <AcsPodTable page={page} emptyText="暂无已回收的 ACS Pod" />
    <Pager loading={page.loading} back={cursors.length ? ()=>setCursors(current=>current.slice(0,-1)) : undefined}
      next={page.data?.nextCursor ? ()=>setCursors([...cursors,page.data!.nextCursor!]) : undefined} />
    <h2 className="font-semibold">ACK CPU Pod 历史（近 30 天，最多 100 条）</h2>
    <WorkloadPodHistoryTable workload="语音转写 CPU" history={cpuHistory} />
  </section>;
}
