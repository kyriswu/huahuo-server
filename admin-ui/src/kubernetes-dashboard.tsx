import { Alert, Button, Input, Select, Space, Table, Tooltip, type TableProps } from 'antd';
import { lazy, Suspense, useEffect, useState } from 'react';
import type { KubernetesHistory, KubernetesNode, KubernetesOverview, KubernetesPod, KubernetesWorkload, KubernetesTerminalCapabilities } from '../../src/contracts/admin-kubernetes';
import { CleanupPodsDialog, PodLogs, WorkloadActionDialog, useKubernetesRefresh, type WorkloadCommand } from './kubernetes-actions';
import { TabStrip } from './navigation';
import { useAdminRead } from './session';
import { CopyValue, Pill } from './ui';
import { ServiceTopology } from './service-topology';
import { isElasticStandby, type ComputeReport, type ElasticReports } from './service-topology-data';
import type { TerminalTarget } from './kubernetes-terminal';
import './kubernetes-dashboard.css';

const OperationsTerminal = lazy(() => import('./kubernetes-terminal').then(module => ({ default: module.OperationsTerminal })));

const tabs = [{ key: 'topology', label: '服务拓扑' }, { key: 'services', label: '服务' }, { key: 'pods', label: '当前 Pod' }, { key: 'history', label: '历史 Pod' }, { key: 'nodes', label: '节点' }] as const;
type Tab = (typeof tabs)[number]['key'];
const workloadStates = {
  ready: ['已就绪', 'success'], starting: ['未就绪 / 更新中', 'warning'], degraded: ['异常', 'danger'],
  stopped: ['已停止', 'neutral'], stopping: ['停止中', 'warning'],
} as const;
const podStates = {
  ready: ['已就绪', 'success'], starting: ['启动中', 'warning'], pending: ['待调度', 'warning'],
  terminating: ['终止中', 'warning'], evicted: ['已驱逐', 'danger'], failed: ['异常', 'danger'],
  completed: ['已完成', 'neutral'], unknown: ['未知', 'neutral'],
} as const;
const namespaces = [
  { value: '', label: '全部命名空间' }, { value: 'ns-applications', label: '应用服务' },
  { value: 'ns-monitoring', label: '监控服务' },
];
const dateFormat = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'medium', hour12: false });
const formatDate = (value: string | null) => value ? dateFormat.format(new Date(value)) : '—';
const pagination = { defaultPageSize: 20, showSizeChanger: true, pageSizeOptions: [10, 20, 50], showTotal: (total: number) => `共 ${total} 条` };

function Metric({ label, value, detail, tone, onClick }: { label: string; value: string; detail: string; tone?: string; onClick: () => void }) {
  return <button type="button" onClick={onClick} className="kubernetes-metric" data-tone={tone}>
    <span>{label}</span><strong>{value}</strong><small>{detail}</small>
  </button>;
}
function ServiceTable({ rows, pods, reports, loading, operationsEnabled, onPods, onAction }: { rows: KubernetesWorkload[]; pods: KubernetesPod[]; reports: ElasticReports; loading: boolean; operationsEnabled: boolean; onPods: (row: KubernetesWorkload) => void; onAction: (command: WorkloadCommand) => void }) {
  const placements = new Map<string, Set<string>>();
  for (const pod of pods) {
    if (!pod.owner || !pod.nodeName) continue;
    const key = `${pod.namespace}/${pod.owner}`;
    const assigned = placements.get(key) ?? new Set<string>();
    assigned.add(pod.nodeName); placements.set(key, assigned);
  }
  const columns: TableProps<KubernetesWorkload>['columns'] = [
    { title: '服务 / 工作负载', width: 245, render: (_, row) => <div className="kubernetes-cell"><strong>{row.name}</strong><small>{row.namespace} · {row.kind}</small></div> },
    { title: '运行状态', width: 164, render: (_, row) => {
      const standby = isElasticStandby(row, pods, reports);
      return <div className="kubernetes-cell"><Pill tone={standby ? 'neutral' : workloadStates[row.state][1]}>{standby ? '按需待命' : workloadStates[row.state][0]}</Pill>
        {standby && <small>节点池 0 / 0 · 无任务</small>}{row.reason && <small>{standby ? `K8s：${row.reason}` : row.reason}</small>}</div>;
    } },
    { title: '就绪 / 期望', width: 104, render: (_, row) => `${row.ready} / ${row.desired}` },
    { title: '当前副本', dataIndex: 'current', width: 88 },
    { title: '运行节点', width: 190, render: (_, row) => {
      const assigned = [...(placements.get(`${row.namespace}/${row.kind}/${row.name}`) ?? [])];
      return <div className="kubernetes-cell"><Tooltip title={assigned.join('、')}><span>{assigned.slice(0, 2).join('、') || '—'}{assigned.length > 2 && ` 等 ${assigned.length} 台`}</span></Tooltip>
        {row.pinnedHostname && <small>固定：{row.pinnedHostname}</small>}</div>;
    } },
    { title: '操作', width: 245, render: (_, row) => <Space wrap size={4}>
      <Button type="link" size="small" onClick={() => onPods(row)}>查看 Pod</Button>
      {operationsEnabled && <>
      <Button size="small" disabled={!row.restartable} onClick={() => onAction({ workload: row, action: 'restart' })}>重启</Button>
      <Tooltip title={row.migrationBlock}><span><Button size="small" disabled={Boolean(row.migrationBlock)} onClick={() => onAction({ workload: row, action: 'move' })}>迁移</Button></span></Tooltip>
      {row.managedPin && <Button size="small" onClick={() => onAction({ workload: row, action: 'unpin' })}>解除固定</Button>}
      </>}
    </Space> },
  ];
  return <Table rowKey="uid" size="small" dataSource={rows} columns={columns} loading={loading} scroll={{ x: 994 }}
    pagination={pagination} locale={{ emptyText: '没有符合条件的服务' }} />;
}

function PodTable({ rows, loading, historical, operationsEnabled, terminalNamespaces, selected, onSelect, onLogs, onTerminal, onCleanup }: {
  rows: KubernetesPod[]; loading: boolean; historical: boolean; operationsEnabled: boolean; selected: string[]; onSelect: (keys: string[]) => void;
  terminalNamespaces: KubernetesTerminalCapabilities['namespaces']; onLogs: (row: KubernetesPod) => void;
  onTerminal: (row: KubernetesPod) => void; onCleanup: (rows: KubernetesPod[]) => void;
}) {
  const columns: TableProps<KubernetesPod>['columns'] = [
    { title: 'Pod / 所属工作负载', width: 275, render: (_, row) => <div className="kubernetes-cell"><CopyValue value={row.name} /><small>{row.namespace} · {row.owner ?? '独立 Pod'}</small></div> },
    { title: '状态', width: 115, render: (_, row) => <Pill tone={podStates[row.state][1]}>{podStates[row.state][0]}</Pill> },
    { title: '节点', width: 170, render: (_, row) => row.nodeName ? <CopyValue value={row.nodeName} /> : '未分配' },
    { title: '重启次数', dataIndex: 'restarts', width: 86 },
    { title: '创建时间', width: 145, render: (_, row) => formatDate(row.createdAt) },
    { title: '状态原因', width: 200, render: (_, row) => <Tooltip title={row.message}><span className="break-all">{row.reason ?? '—'}</span></Tooltip> },
    { title: '操作', width: historical || terminalNamespaces.length ? 132 : 78, render: (_, row) => <Space size={4}>
      <Button type="link" size="small" disabled={!row.containers.length} onClick={() => onLogs(row)}>日志</Button>
      {!historical && terminalNamespaces.includes(row.namespace) && <Button type="link" size="small" disabled={!row.runningContainers?.length} onClick={() => onTerminal(row)}>终端</Button>}
      {historical && operationsEnabled && row.state === 'evicted' && <Button type="link" size="small" danger onClick={() => onCleanup([row])}>清理</Button>}
    </Space> },
  ];
  return <Table rowKey="uid" size="small" dataSource={rows} columns={columns} loading={loading} scroll={{ x: 1100 }}
    pagination={pagination} locale={{ emptyText: historical ? '暂无符合条件的历史 Pod' : '暂无符合条件的当前 Pod' }}
    rowSelection={historical && operationsEnabled ? { selectedRowKeys: selected, onChange: keys => onSelect(keys.map(String)),
      getCheckboxProps: row => ({ disabled: row.state !== 'evicted', 'aria-label': `选择 ${row.name}` }), preserveSelectedRowKeys: false } : undefined}
    expandable={{ expandedRowRender: row => <p className="whitespace-pre-wrap break-words">{row.message ?? row.reason ?? '暂无状态原因'}</p>, rowExpandable: row => Boolean(row.message || row.reason) }} />;
}

function NodeTable({ rows, loading }: { rows: KubernetesNode[]; loading: boolean }) {
  const columns: TableProps<KubernetesNode>['columns'] = [
    { title: '节点', width: 240, render: (_, row) => <div className="kubernetes-cell"><CopyValue value={row.name} /><small>{row.hostname ?? '—'}</small></div> },
    { title: '运行状态', width: 112, render: (_, row) => <Pill tone={row.ready ? 'success' : 'danger'}>{row.ready ? '已就绪' : '未就绪'}</Pill> },
    { title: '调度状态', width: 112, render: (_, row) => <Pill tone={row.schedulable ? 'success' : 'warning'}>{row.schedulable ? '可调度' : '不可调度'}</Pill> },
    { title: '节点压力', width: 160, render: (_, row) => row.pressures.length ? <Pill tone="danger">{row.pressures.join('、')}</Pill> : '正常' },
    { title: '可分配 CPU', dataIndex: 'cpu', width: 120, render: value => value ?? '—' },
    { title: '可分配内存', dataIndex: 'memory', width: 120, render: value => value ?? '—' },
    { title: 'Pod 容量', dataIndex: 'allocatedPods', width: 100, render: value => value ?? '—' },
  ];
  return <Table rowKey="name" size="small" dataSource={rows} columns={columns} loading={loading} scroll={{ x: 970 }} pagination={false}
    locale={{ emptyText: '暂无节点数据' }} />;
}

export function KubernetesDashboardPage({ csrfToken, onSessionExpired }: { csrfToken: string; onSessionExpired: () => void }) {
  const [tab, setTab] = useState<Tab>('topology');
  const [namespace, setNamespace] = useState('');
  const [search, setSearch] = useState('');
  const [podState, setPodState] = useState('');
  const [workload, setWorkload] = useState('');
  const [logPod, setLogPod] = useState<KubernetesPod>();
  const [terminalTarget, setTerminalTarget] = useState<TerminalTarget>();
  const [command, setCommand] = useState<WorkloadCommand>();
  const [cleanup, setCleanup] = useState<KubernetesPod[]>();
  const [selected, setSelected] = useState<string[]>([]);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'warning'; text: string }>();
  const [revision, refresh] = useKubernetesRefresh(5_000);
  const [historyRevision, refreshHistory] = useKubernetesRefresh(60_000);
  const live = useAdminRead<KubernetesOverview>('kubernetes/overview', revision, onSessionExpired, true);
  const history = useAdminRead<KubernetesHistory>('kubernetes/history', historyRevision, onSessionExpired, true);
  const terminalCapabilities = useAdminRead<KubernetesTerminalCapabilities>('kubernetes/terminal/capabilities', historyRevision, onSessionExpired, true);
  const asr = useAdminRead<ComputeReport>('asr/compute-status', revision, onSessionExpired, true);
  const docling = useAdminRead<ComputeReport>('document-parser/compute-status', revision, onSessionExpired, true);
  const reports: ElasticReports = { 'funasr-cpu': asr.data, 'docling-cpu': docling.data };
  const liveAvailable = live.data?.status === 'available';
  const historyAvailable = history.data?.status === 'available';
  const operationsEnabled = liveAvailable && live.data?.operationsEnabled === true;
  const terminalNamespaces = liveAvailable ? terminalCapabilities.data?.namespaces ?? [] : [];
  const environment = live.data?.environment === 'test' ? '测试环境' : live.data?.environment === 'production' ? '正式环境' : live.data?.environment === 'development' ? '开发环境' : live.data?.environment;
  const pods = live.data?.pods ?? [];
  const oldPods = history.data?.pods ?? [];
  const workloads = live.data?.workloads ?? [];
  const nodes = live.data?.nodes ?? [];
  const wanted = search.trim().toLowerCase();
  const contains = (...values: (string | null | undefined)[]) => values.some(value => value?.toLowerCase().includes(wanted));
  const scoped = (row: { namespace: string }) => !namespace || row.namespace === namespace;
  const shownPods = (tab === 'history' ? oldPods : pods).filter(row => scoped(row) && (!podState || row.state === podState)
    && (!workload || row.owner === workload) && contains(row.name, row.nodeName, row.owner, row.reason));
  const filteredWorkloads = workloads.filter(row => scoped(row) && contains(row.name, row.kind, row.pinnedHostname, row.reason));
  const selectedPods = shownPods.filter(pod => selected.includes(pod.uid) && pod.state === 'evicted');
  const readyWorkloads = workloads.filter(row => row.state === 'ready').length;
  const stoppedWorkloads = workloads.filter(row => row.state === 'stopped').length;
  const standbyWorkloads = workloads.filter(row => isElasticStandby(row, pods, reports));
  const unsettledWorkloads = workloads.length - readyWorkloads - stoppedWorkloads - standbyWorkloads.length;
  const readyPods = pods.filter(row => row.state === 'ready').length;
  const evicted = oldPods.filter(row => row.state === 'evicted').length;
  const readyNodes = nodes.filter(row => row.ready).length;
  const activeIssues = pods.filter(row => ['failed', 'pending', 'unknown'].includes(row.state)).length;
  const standbyPods = pods.filter(pod => standbyWorkloads.some(row => pod.namespace === row.namespace && pod.owner === `${row.kind}/${row.name}`)).length;
  useEffect(() => { setSelected([]); }, [tab, namespace, podState, search, workload]);
  function changeTab(next: Tab) { setTab(next); setPodState(''); setWorkload(''); setSearch(''); }
  function showMetric(next: Tab) { changeTab(next); setNamespace(''); }
  function viewPods(row: KubernetesWorkload) {
    changeTab('pods'); setNamespace(row.namespace); setWorkload(`${row.kind}/${row.name}`);
  }
  function refreshAll() { refresh(); refreshHistory(); }
  return <section className="kubernetes-page" aria-labelledby="kubernetes-title">
    <header className="page-heading">
      <div><h1 className="page-title" id="kubernetes-title">Kubernetes 运维</h1><p className="text-sm text-console-muted">服务、容器与节点状态</p></div>
      <Space wrap>
        {terminalCapabilities.data?.node01 && <Button onClick={() => setTerminalTarget({ kind: 'node01' })}>Node01 主机终端</Button>}
        <Button onClick={refreshAll} loading={live.loading || history.loading}>刷新</Button>
      </Space>
    </header>
    <div className="kubernetes-live-meta" role="status">
      {environment && <Pill>{environment}</Pill>}
      <Pill tone={liveAvailable ? 'success' : 'warning'}>{liveAvailable ? '实时监控中' : live.loading ? '正在连接' : '集群状态不可用'}</Pill>
      {!operationsEnabled && <Pill>{terminalNamespaces.length ? '工作负载只读' : '只读模式'}</Pill>}
      {terminalNamespaces.length > 0 && <Pill tone="success">交互终端已启用</Pill>}
      <span>当前状态每 5 秒刷新 · {live.data?.observedAt ? `采集于 ${formatDate(live.data.observedAt)}` : '等待集群数据'}</span>
    </div>
    {(live.error || live.data?.status !== 'available' && live.data && !live.loading) && <Alert type="warning" showIcon
      title={live.data?.status === 'unconfigured' ? '当前环境未接入 Kubernetes' : '暂时无法读取集群，请检查运行权限或稍后刷新。'} />}
    <div className="kubernetes-metrics">
      <Metric label="服务就绪" value={liveAvailable ? `${readyWorkloads} / ${workloads.length}` : '—'} detail={liveAvailable ? `${unsettledWorkloads} 个未就绪 · ${standbyWorkloads.length} 个按需待命 · ${stoppedWorkloads} 个已停止` : '等待数据'} tone={unsettledWorkloads ? 'warning' : undefined} onClick={() => showMetric('services')} />
      <Metric label="当前 Pod" value={liveAvailable ? `${readyPods} / ${pods.length}` : '—'} detail={liveAvailable ? `${activeIssues} 个待调度或异常${standbyPods ? `（${standbyPods} 个按需待命）` : ''}` : '等待数据'} tone={activeIssues > standbyPods ? 'warning' : undefined} onClick={() => showMetric('pods')} />
      <Metric label="历史驱逐" value={historyAvailable ? String(evicted) : '—'} detail={historyAvailable ? `${oldPods.length} 个终态记录` : '等待历史数据'} onClick={() => { showMetric('history'); setPodState('evicted'); }} />
      <Metric label="节点就绪" value={liveAvailable ? `${readyNodes} / ${nodes.length}` : '—'} detail={liveAvailable ? `${nodes.filter(node => node.pressures.length).length} 台存在资源压力` : '等待数据'} onClick={() => showMetric('nodes')} />
    </div>
    {feedback && <Alert type={feedback.type} showIcon title={feedback.text} closable onClose={() => setFeedback(undefined)} />}
    <TabStrip sticky={false} label="Kubernetes 运维" items={tabs} value={tab} onChange={changeTab} controls="kubernetes-panel" />
    <div id="kubernetes-panel" role="tabpanel" aria-label={tabs.find(item => item.key === tab)?.label} className="grid min-w-0 gap-3">
      {tab === 'topology' && <ServiceTopology overview={live.data} reports={reports} onPods={viewPods} />}
      {tab !== 'topology' && <div className="kubernetes-filters">
        {tab !== 'nodes' && <Select aria-label="命名空间" options={namespaces} value={namespace} onChange={setNamespace} />}
        {tab === 'pods' || tab === 'history' ? <Select aria-label="Pod 状态" value={podState} onChange={setPodState}
          options={[{ value: '', label: '全部状态' }, ...Object.entries(podStates).filter(([state]) => tab === 'history'
            ? ['failed', 'evicted', 'completed'].includes(state) : !['evicted', 'completed'].includes(state)).map(([value, [label]]) => ({ value, label }))]} /> : null}
        <Input.Search aria-label="名称搜索" placeholder={tab === 'nodes' ? '搜索节点' : '搜索名称、节点或原因'} allowClear value={search} onChange={event => setSearch(event.target.value)} />
        {workload && <Button onClick={() => setWorkload('')}>{workload} ×</Button>}
        {tab === 'history' && operationsEnabled && <Button danger disabled={!historyAvailable || !selectedPods.length || selectedPods.length > 20}
          onClick={() => setCleanup(selectedPods)}>清理所选 ({selectedPods.length})</Button>}
      </div>}
      {tab === 'services' && <ServiceTable rows={filteredWorkloads} pods={pods} reports={reports} operationsEnabled={operationsEnabled} loading={!live.data && Boolean(live.loading)} onPods={viewPods} onAction={setCommand} />}
      {tab === 'nodes' && <NodeTable rows={nodes.filter(row => contains(row.name, row.hostname))} loading={!live.data && Boolean(live.loading)} />}
      {tab === 'history' && <>
        <p className="text-sm text-console-muted">显示 Kubernetes 仍保留的终态 Pod，每分钟刷新。{operationsEnabled && '最多选择 20 条已驱逐记录进行清理。'}{history.data?.observedAt && `最近采集 ${formatDate(history.data.observedAt)}`}</p>
        {!historyAvailable && !history.loading && <Alert type="warning" showIcon title="暂时无法读取历史 Pod。" />}
      </>}
      {(tab === 'pods' || tab === 'history') && <PodTable rows={shownPods} loading={Boolean(tab === 'pods' ? !live.data && live.loading : !history.data && history.loading)}
        historical={tab === 'history'} operationsEnabled={operationsEnabled} terminalNamespaces={terminalNamespaces} selected={selected} onSelect={setSelected} onLogs={setLogPod} onTerminal={pod => setTerminalTarget({ kind: 'pod', pod })} onCleanup={setCleanup} />}
    </div>
    {logPod && <PodLogs key={logPod.uid} pod={logPod} onSessionExpired={onSessionExpired} onClose={() => setLogPod(undefined)} />}
    {terminalTarget && <Suspense fallback={<p role="status">正在加载终端…</p>}><OperationsTerminal key={terminalTarget.kind === 'pod' ? terminalTarget.pod.uid : 'node01'} target={terminalTarget} csrfToken={csrfToken} onSessionExpired={onSessionExpired} onClose={() => setTerminalTarget(undefined)} /></Suspense>}
    {command && <WorkloadActionDialog command={command} nodes={nodes} csrfToken={csrfToken} onSessionExpired={onSessionExpired}
      onClose={() => setCommand(undefined)} onDone={() => { setCommand(undefined); refresh(); setFeedback({ type: 'success', text: '操作已提交，正在等待 Kubernetes 更新服务状态。' }); }} />}
    {cleanup && <CleanupPodsDialog pods={cleanup} csrfToken={csrfToken} onSessionExpired={onSessionExpired}
      onClose={() => setCleanup(undefined)} onDone={(removed, failed) => { setCleanup(undefined); setSelected(keys => keys.filter(key => !removed.includes(key))); refreshHistory();
        setFeedback({ type: failed ? 'warning' : 'success', text: `已提交 ${removed.length} 条清理请求${failed ? `，${failed} 条未能确认，请刷新后检查。` : '。'}` }); }} />}
  </section>;
}
