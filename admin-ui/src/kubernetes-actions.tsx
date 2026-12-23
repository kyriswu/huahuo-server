import { Alert, Button, Drawer, Modal, Select, Space, Switch } from 'antd';
import { useEffect, useState } from 'react';
import type { KubernetesActionResult, KubernetesLog, KubernetesNode, KubernetesPod, KubernetesWorkload, KubernetesWorkloadAction } from '../../src/contracts/admin-kubernetes';
import { adminRequest, AdminApiError, useAdminRead } from './session';

export const kubernetesActionError = (error: unknown) => {
  if (!(error instanceof AdminApiError)) return '请求失败，请刷新状态后重试。';
  switch (error.code) {
    case 'KUBERNETES_OBJECT_CHANGED': return '对象已发生变化，请刷新后重新选择。';
    case 'KUBERNETES_OBJECT_NOT_FOUND': return '对象已不存在，请刷新。';
    case 'KUBERNETES_NODE_UNAVAILABLE': return '目标节点当前不可调度，或与工作负载的节点选择、污点约束不匹配。';
    case 'KUBERNETES_MIGRATION_UNAVAILABLE': return '此工作负载的当前配置不支持该迁移操作。';
    case 'KUBERNETES_RESTART_UNAVAILABLE': return '此工作负载当前无法执行滚动重启。';
    case 'KUBERNETES_POD_NOT_EVICTED': return '此 Pod 已发生变化，无法清理。';
    case 'KUBERNETES_OPERATIONS_DISABLED': return '当前环境只开放状态与日志查看。';
    case 'KUBERNETES_PERMISSION_DENIED': return '集群未授予此操作所需的权限。';
    case 'KUBERNETES_REQUEST_REJECTED': return '集群拒绝了操作，请刷新检查状态。';
    default: return '暂时无法确认操作结果，请刷新检查状态。';
  }
};

export function useKubernetesRefresh(interval: number, enabled = true) {
  const [revision, refresh] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    const update = () => { if (!document.hidden) refresh(value => value + 1); };
    const timer = window.setInterval(update, interval);
    document.addEventListener('visibilitychange', update);
    return () => { window.clearInterval(timer); document.removeEventListener('visibilitychange', update); };
  }, [interval, enabled]);
  return [revision, () => refresh(value => value + 1)] as const;
}

export function PodLogs({ pod, onClose, onSessionExpired }: { pod: KubernetesPod; onClose: () => void; onSessionExpired: () => void }) {
  const [container, setContainer] = useState(pod.containers[0]);
  const [previous, setPrevious] = useState(false);
  const [auto, setAuto] = useState(false);
  const [revision, refresh] = useKubernetesRefresh(5_000, auto);
  const path = container ? `kubernetes/logs?${new URLSearchParams({ namespace: pod.namespace, name: pod.name,
    uid: pod.uid, container, previous: String(previous) })}` : null;
  const { data, loading, error } = useAdminRead<KubernetesLog>(path, revision, onSessionExpired, true);
  return <Drawer open title="Pod 日志" onClose={onClose} size="large">
    <div className="grid gap-3">
      <div className="break-all text-console-muted text-sm">{pod.namespace} / {pod.name}</div>
      <Space wrap>
        <Select aria-label="容器" value={container} onChange={setContainer} options={pod.containers.map(name => ({ label: name, value: name }))} />
        <label className="inline-flex items-center gap-2"><Switch size="small" checked={previous} onChange={setPrevious} />上一次容器日志</label>
        <label className="inline-flex items-center gap-2"><Switch size="small" checked={auto} onChange={setAuto} />自动刷新</label>
        <Button onClick={refresh} loading={loading}>刷新</Button>
      </Space>
      {data && <p className="text-sm text-console-muted">最近 300 行 · {new Date(data.observedAt).toLocaleTimeString('zh-CN', { hour12: false })}</p>}
      {error && <Alert type="warning" showIcon title="无法读取日志，容器可能尚未启动或日志已回收。" />}
      <pre className="kubernetes-log-output" aria-busy={loading}>{data?.text || (loading ? '正在读取日志…' : '暂无日志')}</pre>
    </div>
  </Drawer>;
}

export type WorkloadCommand = { workload: KubernetesWorkload; action: KubernetesWorkloadAction['action'] };
export function WorkloadActionDialog({ command, nodes, csrfToken, onSessionExpired, onClose, onDone }: {
  command: WorkloadCommand; nodes: KubernetesNode[]; csrfToken: string; onSessionExpired: () => void;
  onClose: () => void; onDone: () => void;
}) {
  const { workload, action } = command;
  const [nodeName, setNodeName] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const title = action === 'restart' ? '重启服务' : action === 'move' ? '迁移到节点' : '恢复自动调度';
  const target = { namespace: workload.namespace, name: workload.name, uid: workload.uid,
    kind: workload.kind, generation: workload.generation };
  async function submit() {
    if (busy || (action === 'move' && !nodeName)) return;
    setBusy(true); setError('');
    const body: KubernetesWorkloadAction = action === 'move' ? { ...target, action, nodeName: nodeName! } : { ...target, action };
    try {
      await adminRequest<KubernetesActionResult>('kubernetes/workload-action', { method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken }, body: JSON.stringify(body) });
      onDone();
    } catch (cause) {
      if (cause instanceof AdminApiError && cause.status === 401) onSessionExpired();
      else setError(kubernetesActionError(cause));
    } finally { setBusy(false); }
  }
  return <Modal open title={title} okText="确认提交" cancelText="取消" onCancel={busy ? undefined : onClose} onOk={() => void submit()}
    confirmLoading={busy} closable={!busy} mask={{ closable: !busy }} okButtonProps={{ disabled: action === 'move' && !nodeName }}>
    <div className="grid gap-3">
      <p className="break-all font-medium">{workload.namespace} / {workload.name}</p>
      {action === 'move' && <>
        <label className="grid gap-2">目标节点
          <Select placeholder="选择就绪节点" value={nodeName} onChange={setNodeName} options={nodes.filter(node => node.hostname).map(node => ({
            label: `${node.name}${node.schedulable ? '' : '（不可调度）'}`,
            value: node.name, disabled: !node.schedulable || node.hostname === workload.pinnedHostname,
          }))} />
        </label>
        <p>会通过滚动更新把新 Pod 调度到所选节点，保留现有资源和调度约束。节点固定配置将持续生效，后续发布清单可能覆盖该配置。</p>
      </>}
      {action === 'unpin' && <p>移除看板设置的节点固定配置，Kubernetes 将按原有调度约束重新选择节点并滚动更新。</p>}
      {action === 'restart' && <p>控制器会按工作负载的更新策略重新创建 Pod，服务可能短暂中断。提交后可在看板查看就绪状态。</p>}
      {error && <Alert showIcon type="error" title={error} />}
    </div>
  </Modal>;
}

export function CleanupPodsDialog({ pods, csrfToken, onSessionExpired, onClose, onDone }: {
  pods: KubernetesPod[]; csrfToken: string; onSessionExpired: () => void; onClose: () => void;
  onDone: (removed: string[], failed: number) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState(0);
  async function submit() {
    if (busy) return;
    setBusy(true);
    const removed: string[] = [];
    let failed = 0;
    for (const [index, pod] of pods.entries()) {
      try {
        await adminRequest<KubernetesActionResult>('kubernetes/cleanup', { method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
          body: JSON.stringify({ namespace: pod.namespace, name: pod.name, uid: pod.uid }) });
        removed.push(pod.uid);
      } catch (cause) {
        if (cause instanceof AdminApiError && cause.status === 401) { onSessionExpired(); return; }
        failed++;
      }
      setProgress(index + 1);
    }
    onDone(removed, failed);
  }
  return <Modal open title={`清理 ${pods.length} 个已驱逐 Pod`} onCancel={busy ? undefined : onClose}
    onOk={() => void submit()} okText="确认清理" cancelText="取消" okButtonProps={{ danger: true }} confirmLoading={busy}
    closable={!busy} mask={{ closable: !busy }}>
    <p>将删除已终止的 Pod 记录，并在管理操作审计中保留驱逐原因。历史容器日志可能无法再通过 Pod 访问。</p>
    {pods.length === 1 && <p className="break-all text-console-muted">{pods[0]?.name}</p>}
    {busy && <p role="status">已处理 {progress} / {pods.length}</p>}
  </Modal>;
}
