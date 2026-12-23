import { Alert, Button, Drawer, Select, Space } from 'antd';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import { useEffect, useRef, useState } from 'react';
import type { KubernetesPod, KubernetesTerminalInput, KubernetesTerminalSession, KubernetesTerminalStart } from '../../src/contracts/admin-kubernetes';
import { AdminApiError, adminRequest } from './session';
import '@xterm/xterm/css/xterm.css';

type State = 'idle' | 'connecting' | 'open' | 'closed' | 'failed';
const reasons: Record<string, string> = {
  permission_denied: '集群未授予执行容器命令的权限。',
  shell_failed: '无法启动所选 Shell，容器可能没有安装它，或 Shell 已异常退出。',
  timeout: '终端会话已超时，请重新连接。',
  authorization_expired: '管理员会话已失效，请重新登录。',
  admin_shutdown: '管理服务正在退出，请稍后重新连接。',
  slow_consumer: '终端输出过快，连接已停止。',
  output_limit: '终端输出过快，连接已停止。',
};

export type TerminalTarget = { kind: 'pod'; pod: KubernetesPod } | { kind: 'node01' };
export function OperationsTerminal({ target, csrfToken, onClose, onSessionExpired }: {
  target: TerminalTarget; csrfToken: string; onClose: () => void; onSessionExpired: () => void;
}) {
  const pod = target.kind === 'pod' ? target.pod : undefined;
  const [container, setContainer] = useState(pod?.runningContainers?.[0]);
  const [shell, setShell] = useState<KubernetesTerminalStart['shell']>('/bin/sh');
  const [state, setState] = useState<State>('idle');
  const [error, setError] = useState('');
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  const [terminalReady, setTerminalReady] = useState(false);
  const terminal = useRef<Terminal>(null);
  const mounted = useRef(false);
  const connection = useRef<{ id: string; events: EventSource; active: boolean }>(null);
  const input = useRef('');
  const size = useRef<KubernetesTerminalInput['size']>(undefined);
  const pending = useRef(false);
  const flushTimer = useRef<number>(undefined);
  const headers = { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken };
  const closeSession = (id: string) => adminRequest(`kubernetes/terminal/${id}`, { method: 'DELETE', headers: { 'X-CSRF-Token': csrfToken }, keepalive: true }).catch(() => undefined);

  function disconnect() {
    const current = connection.current;
    connection.current = null;
    if (flushTimer.current !== undefined) window.clearTimeout(flushTimer.current);
    flushTimer.current = undefined;
    input.current = '';
    if (current) {
      current.active = false;
      current.events.close();
      void closeSession(current.id);
    }
  }

  function schedule() {
    if (!connection.current?.active || pending.current || flushTimer.current !== undefined || (!input.current && !size.current)) return;
    flushTimer.current = window.setTimeout(() => { flushTimer.current = undefined; void flush(); }, 60);
  }

  async function flush() {
    const current = connection.current;
    if (!current?.active || pending.current) return;
    const chunks = Array.from(input.current);
    const data = chunks.slice(0, 2048).join('');
    input.current = chunks.slice(2048).join('');
    const body: KubernetesTerminalInput = { ...(data ? { input: data } : {}), ...(size.current ? { size: size.current } : {}) };
    size.current = undefined;
    if (!body.input && !body.size) return;
    pending.current = true;
    try {
      await adminRequest(`kubernetes/terminal/${current.id}/input`, { method: 'POST', headers, body: JSON.stringify(body) });
    } catch (cause) {
      if (connection.current === current) {
        disconnect(); setState('failed'); setError('终端输入发送失败，连接已关闭。');
        if (cause instanceof AdminApiError && cause.status === 401) onSessionExpired();
      }
    } finally { pending.current = false; schedule(); }
  }

  useEffect(() => {
    if (!host) return;
    mounted.current = true;
    const instance = new Terminal({ cursorBlink: true, fontSize: 14, fontFamily: 'SFMono-Regular, Consolas, monospace',
      scrollback: 2000, theme: { background: '#111827', foreground: '#e5e7eb', cursor: '#f9fafb' } });
    const fit = new FitAddon();
    terminal.current = instance;
    instance.loadAddon(fit);
    instance.open(host);
    instance.onData(data => {
      if (!connection.current?.active) return;
      if (input.current.length + data.length > 32768) {
        disconnect(); setState('failed'); setError('终端输入超过限制，连接已关闭。'); return;
      }
      input.current += data;
      schedule();
    });
    instance.onResize(({ cols, rows }) => { size.current = { cols: Math.max(1, Math.min(cols, 500)), rows: Math.max(1, Math.min(rows, 500)) }; schedule(); });
    const observer = new ResizeObserver(() => fit.fit());
    observer.observe(host);
    fit.fit();
    setTerminalReady(true);
    return () => {
      mounted.current = false;
      disconnect(); observer.disconnect(); instance.dispose(); terminal.current = null;
    };
    // The Drawer mounts its portal after the parent effect can first run.
  }, [host]);

  async function connect() {
    if ((pod && !container) || !terminalReady || state === 'connecting' || state === 'open') return;
    disconnect(); setState('connecting'); setError(''); terminal.current?.reset();
    try {
      const body: KubernetesTerminalStart | Record<string, never> = pod && container
        ? { namespace: pod.namespace, name: pod.name, uid: pod.uid, container, shell } : {};
      const path = pod ? 'kubernetes/terminal' : 'kubernetes/terminal/node01';
      const { id } = await adminRequest<KubernetesTerminalSession>(path, { method: 'POST', headers, body: JSON.stringify(body) });
      if (!mounted.current) { void closeSession(id); return; }
      const events = new EventSource(`/admin/api/v1/kubernetes/terminal/${id}/events`);
      const current = { id, events, active: false };
      connection.current = current;
      events.onmessage = message => {
        if (connection.current !== current) return;
        try {
          const event = JSON.parse(message.data) as { type: string; state?: State; data?: string; reason?: string };
          if (event.type === 'output' && typeof event.data === 'string') {
            terminal.current?.write(Uint8Array.from(atob(event.data), character => character.charCodeAt(0)));
          } else if (event.type === 'state' && event.state === 'open') {
            current.active = true; setState('open');
            const instance = terminal.current;
            if (instance) { size.current = { cols: Math.max(1, Math.min(instance.cols, 500)), rows: Math.max(1, Math.min(instance.rows, 500)) }; instance.focus(); }
            schedule();
          } else if (event.type === 'state' && (event.state === 'closed' || event.state === 'failed')) {
            disconnect(); setState(event.state);
            if (event.reason === 'permission_denied' && !pod) setError('云助手未授予 Node01 会话权限。');
            else if (event.reason && reasons[event.reason]) setError(reasons[event.reason]!);
            else if (event.state === 'failed') setError(pod ? '终端连接失败，请检查容器状态后重试。' : 'Node01 云助手连接失败，请稍后重试。');
          }
        } catch { disconnect(); setState('failed'); setError('终端响应异常，连接已关闭。'); }
      };
      events.onerror = () => {
        if (connection.current !== current) return;
        disconnect(); setState('failed'); setError('终端连接已断开，请重新连接。');
      };
    } catch (cause) {
      if (!mounted.current) return;
      setState('failed');
      if (cause instanceof AdminApiError && cause.status === 401) onSessionExpired();
      else if (cause instanceof AdminApiError && cause.code === 'KUBERNETES_TERMINAL_BUSY') setError('已有活动终端，请关闭后重试。');
      else if (cause instanceof AdminApiError && cause.code === 'KUBERNETES_CONTAINER_NOT_RUNNING') setError('所选容器当前未运行，请刷新 Pod 状态。');
      else if (cause instanceof AdminApiError && cause.status === 403) setError(pod ? '当前环境或集群权限不允许打开终端。' : '当前环境尚未启用 Node01 云助手会话权限。');
      else setError(pod ? '无法打开终端，请刷新 Pod 状态后重试。' : '无法打开 Node01 云助手终端，请检查连接配置后重试。');
    }
  }

  const busy = state === 'connecting' || state === 'open';
  return <Drawer open title={pod ? 'Pod 交互终端' : 'Node01 主机终端'} onClose={onClose} size="large">
    <div className="grid gap-3">
      <p className="break-all text-console-muted text-sm">{pod ? `${pod.namespace} / ${pod.name}` : 'Node01 · ecs-assist-user'}</p>
      <Space wrap>
        {pod && <><Select aria-label="终端容器" value={container} onChange={setContainer} disabled={busy} placeholder="选择运行中的容器"
          options={(pod.runningContainers ?? []).map(name => ({ label: name, value: name }))} />
        <Select aria-label="Shell" value={shell} onChange={setShell} disabled={busy} options={['/bin/sh', '/bin/bash'].map(value => ({ label: value, value }))} /></>}
        {state === 'open' ? <Button key="disconnect" onClick={() => { disconnect(); setState('closed'); }}>断开</Button>
          : <Button key="connect" type="primary" disabled={Boolean(pod && !container) || !terminalReady} loading={state === 'connecting'} onClick={() => void connect()}>连接</Button>}
        <span role="status">{({ idle: '未连接', connecting: '正在连接', open: '已连接', closed: '已断开', failed: '连接失败' })[state]}</span>
      </Space>
      <p className="text-sm text-console-muted">测试环境 · {pod ? 'Shell 命令直接在所选容器执行。' : '命令直接在 Node01 主机以 ecs-assist-user 身份执行。'}会话最长 30 分钟，关闭窗口自动断开。</p>
      {error && <Alert type="warning" showIcon title={error} />}
      <div className="kubernetes-terminal-surface" ref={setHost} aria-label={pod ? 'Pod Shell 终端' : 'Node01 Shell 终端'} />
    </div>
  </Drawer>;
}
