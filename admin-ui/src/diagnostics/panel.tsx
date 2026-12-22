import { Bubble, Sender } from '@ant-design/x';
import { Alert, Button } from 'antd';
import { useEffect, useRef, useState } from 'react';
import type { ClientLogItem } from '../../../src/contracts/client-logs';
import type { DiagnosticResult, DiagnosticScenario, DiagnosticTurn } from '../../../src/contracts/diagnostics';
import { Icon } from '../icons';
import { AdminApiError, adminRequest } from '../session';
import { Finding } from './result';
import './panel.css';

interface Props {
  initialLog?: ClientLogItem;
  environment: 'test' | 'production' | 'development';
  open: boolean;
  csrfToken: string;
  onClose: () => void;
  onChooseLog: () => void;
  onSessionExpired: () => void;
}
type Source = { log: ClientLogItem } | { attachmentId: string; name: string };
type Message = { key: number; user: string } | { key: number; result: DiagnosticResult };
const questions = ['文件上传成功了吗？', '录音为什么没有文字？', '为什么文档打不开？'];
const roles = {
  user: { placement: 'end' as const, shape: 'corner' as const, styles: { content: { background: 'var(--primary-soft)', whiteSpace: 'pre-wrap' as const } } },
  ai: { placement: 'start' as const, variant: 'borderless' as const,
    styles: { root: { paddingInlineEnd: 0 }, body: { width: '100%' }, content: { padding: 0, minHeight: 0 } } },
};
const uploadLimit = 64 * 1024 * 1024;

function errorMessage(error: unknown) {
  const code = error instanceof AdminApiError ? error.code : undefined;
  const messages: Record<string, string> = {
    ADMIN_FORBIDDEN: '当前账号没有读取排查记录的权限。',
    CLIENT_LOG_NOT_FOUND: '这份日志已过期或无法获得，请重新选择。',
    CLIENT_LOG_STORAGE_UNAVAILABLE: '暂时无法读取原始日志包。',
    DIAGNOSTICS_ARCHIVE_INVALID: '日志格式不正确，或与登记的账号和日期不一致。',
    DIAGNOSTICS_ARCHIVE_LIMIT: '日志文件或解压内容超过本次读取上限。',
    DIAGNOSTICS_ATTACHMENT_EXPIRED: '附件已失效，请重新添加。',
    DIAGNOSTICS_DATABASE_NOT_READ_ONLY: '只读数据库权限校验未通过，排查已停止。',
    DIAGNOSTICS_HARNESS_UNAVAILABLE: '排障服务暂不可用，请稍后继续。',
    DIAGNOSTICS_DISABLED: '当前环境的排障服务尚未启用。',
    DIAGNOSTICS_BUSY: '已有排查正在进行，请稍后重试。',
  };
  return code && messages[code] ? messages[code] : '暂时无法完成本次排查，请重试。';
}

export default function DiagnosticsPanel({ initialLog, environment, open, csrfToken, onClose, onChooseLog, onSessionExpired }: Props) {
  const [source, setSource] = useState<Source | undefined>(() => initialLog ? { log: initialLog } : undefined);
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState<'reading' | 'uploading'>();
  const [error, setError] = useState('');
  const [previous, setPrevious] = useState<DiagnosticScenario>('unknown');
  const [choice, setChoice] = useState<string>();
  const controller = useRef<AbortController | null>(null);
  const sequence = useRef(0);
  const automatic = useRef<Source | undefined>(undefined);
  const title = useRef<HTMLHeadingElement>(null);
  const file = useRef<HTMLInputElement>(null);

  useEffect(() => () => { controller.current?.abort(); controller.current = null; automatic.current = undefined; }, []);
  useEffect(() => { if (open) title.current?.focus({ preventScroll: true }); }, [open]);

  function start(kind: 'reading' | 'uploading') {
    controller.current?.abort();
    const current = new AbortController();
    controller.current = current;
    setBusy(kind); setError('');
    return current;
  }
  function finish(current: AbortController) {
    if (controller.current === current) { controller.current = null; setBusy(undefined); }
  }
  function failed(cause: unknown, current: AbortController) {
    if (current.signal.aborted || controller.current !== current) return;
    if (cause instanceof AdminApiError && cause.status === 401) onSessionExpired();
    else {
      if (cause instanceof AdminApiError && cause.status === 403) {
        setMessages([]); setSource(undefined); setChoice(undefined);
      }
      setError(errorMessage(cause));
    }
  }

  async function submit(question: string, selected?: string) {
    if (!source || controller.current || !question.trim()) return;
    const current = start('reading');
    const payload: DiagnosticTurn = {
      ...('log' in source ? { logId: source.log.logId } : { attachmentId: source.attachmentId }),
      question: question.trim(), previous, ...(selected ?? choice ? { choice: selected ?? choice } : {}),
    };
    setInput('');
    setMessages(items => [...items.slice(-18), { key: ++sequence.current, user: payload.question }]);
    try {
      const result = await adminRequest<DiagnosticResult>('diagnostics/turn', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
        body: JSON.stringify(payload), signal: current.signal,
      });
      if (current.signal.aborted || controller.current !== current) return;
      setPrevious(result.scenario);
      setChoice(result.selectedChoice);
      setMessages(items => [...items, { key: ++sequence.current, result }]);
    } catch (cause) { failed(cause, current); }
    finally { finish(current); }
  }
  useEffect(() => {
    if (source && automatic.current !== source && !controller.current) {
      automatic.current = source;
      void submit('请先分析这份日志');
    }
  }, [source]);

  function clearConversation() {
    controller.current?.abort(); controller.current = null;
    setBusy(undefined); setMessages([]); setPrevious('unknown'); setChoice(undefined); setInput(''); setError('');
  }
  async function attach(attachment: File) {
    if (!/\.(zip|jsonl)$/i.test(attachment.name) || !attachment.size || attachment.size > uploadLimit) {
      setError('请选择不超过 64 MiB 的 ZIP 或 JSONL 日志文件。'); return;
    }
    clearConversation();
    setSource(undefined);
    const current = start('uploading');
    try {
      const result = await adminRequest<{ attachmentId: string }>('diagnostics/attachments', {
        method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-CSRF-Token': csrfToken },
        body: attachment, signal: current.signal,
      });
      if (!current.signal.aborted && controller.current === current) setSource({ ...result, name: attachment.name });
    } catch (cause) { failed(cause, current); }
    finally { finish(current); }
  }

  function stop() {
    controller.current?.abort(); controller.current = null; setBusy(undefined); setError('已停止本次排查。');
  }
  const last = messages.at(-1)?.key;
  const items = messages.map(message => 'user' in message ? { key: message.key, role: 'user', content: message.user } : {
    key: message.key, role: 'ai', content: <Finding result={message.result}
      select={message.key === last && !busy ? id => void submit('请核对这条记录', id) : undefined} />,
  });
  if (busy === 'reading') items.push({ key: -1, role: 'ai', content: '正在核对日志和相关业务记录…' });

  return <section className="diagnostics-panel" hidden={!open} aria-label="只读排障助手" onKeyDown={event => {
    if (event.key === 'Escape') { event.stopPropagation(); onClose(); }
  }}>
    <header className="diagnostics-header">
      <div className="diagnostics-heading"><h2 ref={title} tabIndex={-1}>排障助手</h2>
        <span className="diagnostics-environment">{environment === 'test' ? '测试环境' : environment === 'production' ? '正式环境' : '本地环境'} · 只读</span></div>
      <Button type="text" size="small" aria-label="收起排障助手" onClick={onClose}>收起</Button>
    </header>
    {source && <div className="diagnostics-material">
      <Icon name="logs" />
      <span>{'log' in source ? `logs-${source.log.logDate}.zip · ${source.log.userId.slice(0, 8)}…` : source.name}</span>
      <Button type="text" size="small" onClick={() => { clearConversation(); setSource(undefined); }}>更换</Button>
    </div>}
    {source && 'attachmentId' in source && <p className="diagnostics-note">手动添加的日志只读取附件中的事件。</p>}
    <div className="diagnostics-history" role="log" aria-label="排查对话" aria-busy={Boolean(busy)}>
      {!messages.length && !busy ? <div className="diagnostics-welcome">
        <h3>{source ? '这次遇到了什么问题？' : '选择需要排查的日志'}</h3>
        <p>{source ? '描述问题的表现，助手会核对相关记录。' : '从用户日志选择已登记的日志包，或添加本地日志。'}</p>
        {!source && <div className="diagnostics-start">
          <Button type="primary" onClick={onChooseLog}>选择用户日志</Button>
          <Button onClick={() => file.current?.click()}>添加日志</Button>
        </div>}
      </div> : <Bubble.List items={items} role={roles} autoScroll styles={{ root: { height: '100%' } }} />}
    </div>
    <div className="diagnostics-composer">
      {error && <Alert type="warning" showIcon title={error} />}
      {busy === 'uploading' && <p role="status">正在读取附件… <Button size="small" onClick={stop}>停止</Button></p>}
      {source && (!messages.length || previous === 'unknown') && !busy && <div className="diagnostics-suggestions">{questions.map(question =>
        <Button key={question} size="small" onClick={() => void submit(question)}>{question}</Button>)}</div>}
      <input ref={file} type="file" accept=".zip,.jsonl" hidden onChange={event => {
        const selected = event.currentTarget.files?.[0]; event.currentTarget.value = '';
        if (selected) void attach(selected);
      }} />
      <Sender value={input} onChange={value => setInput(value.slice(0, 500))}
        loading={busy === 'reading'} readOnly={!source || busy === 'uploading'}
        onSubmit={value => void submit(value)} onCancel={stop}
        aria-label="描述或继续追问问题" placeholder={source ? '描述或继续追问问题' : '请先选择一份日志'} autoSize={{ minRows: 1, maxRows: 3 }}
        prefix={<Button type="text" size="small" title="添加 ZIP 或 JSONL" aria-label="添加日志附件" onClick={() => file.current?.click()}>
          <Icon name="plus" /></Button>}
        suffix={(_, { components: { SendButton, LoadingButton } }) => busy === 'reading'
          ? <LoadingButton aria-label="停止排查" title="停止排查" />
          : <SendButton disabled={!source || !input.trim() || Boolean(busy)} aria-label="发送问题" title="发送问题" />} />
    </div>
  </section>;
}
