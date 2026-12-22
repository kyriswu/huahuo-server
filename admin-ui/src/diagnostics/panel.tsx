import { Bubble, Sender } from '@ant-design/x';
import { Button } from 'antd';
import { useEffect, useRef, useState } from 'react';
import type { ClientLogItem } from '../../../src/contracts/client-logs';
import type { DiagnosticResult, DiagnosticTurn } from '../../../src/contracts/diagnostics';
import { Icon } from '../icons';
import { AdminApiError, adminRequest } from '../session';
import './panel.css';

interface Props {
  initialLog?: ClientLogItem;
  open: boolean;
  csrfToken: string;
  onClose: () => void;
  onSessionExpired: () => void;
}
type Source = { log: ClientLogItem } | { attachmentId: string; file: File };
interface Turn { key: number; question: string; answer?: string }
const roles = {
  user: { placement: 'end' as const, shape: 'corner' as const,
    styles: { content: { background: 'var(--primary-soft)', whiteSpace: 'pre-wrap' as const } } },
  ai: { placement: 'start' as const, variant: 'borderless' as const,
    styles: { content: { paddingInline: 0, whiteSpace: 'pre-wrap' as const } } },
};
const extensions = '.zip,.jsonl,.ndjson,.log,.txt';
const errors: Record<string, string> = {
  ADMIN_FORBIDDEN: '当前账号没有日志读取权限。',
  CLIENT_LOG_NOT_FOUND: '查不到，这份日志已失效。',
  CLIENT_LOG_STORAGE_UNAVAILABLE: '暂时查不到，原始日志包读取失败。',
  DIAGNOSTICS_ARCHIVE_INVALID: '读不到这份日志，文件格式或登记信息不匹配。',
  DIAGNOSTICS_ARCHIVE_LIMIT: '读不到这份日志，文件或解压后的内容超过上限。',
  DIAGNOSTICS_DATABASE_NOT_READ_ONLY: '暂时查不到，数据库只读校验未通过。',
  DIAGNOSTICS_HARNESS_UNAVAILABLE: '暂时查不到，日志问答服务当前不可用。',
  DIAGNOSTICS_BUSY: '暂时查不到，日志服务正忙。',
};
function errorText(error: unknown) {
  return (error instanceof AdminApiError && error.code && errors[error.code]) || '暂时查不到，本次读取失败。';
}

export default function DiagnosticsPanel({ initialLog, open, csrfToken, onClose, onSessionExpired }: Props) {
  const [source, setSource] = useState<Source | undefined>(() => initialLog ? { log: initialLog } : undefined);
  const [turns, setTurns] = useState<Turn[]>([]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState<'reading' | 'uploading'>();
  const [notice, setNotice] = useState('');
  const [dragging, setDragging] = useState(false);
  const controller = useRef<AbortController | null>(null);
  const sequence = useRef(0), dragDepth = useRef(0);
  const filePicker = useRef<HTMLInputElement>(null);
  const title = useRef<HTMLHeadingElement>(null);

  useEffect(() => () => { controller.current?.abort(); controller.current = null; }, []);
  useEffect(() => { if (open) title.current?.focus({ preventScroll: true }); }, [open]);

  function start(kind: 'reading' | 'uploading') {
    controller.current?.abort();
    const current = new AbortController();
    controller.current = current;
    setBusy(kind); setNotice('');
    return current;
  }
  function finish(current: AbortController) {
    if (controller.current === current) { controller.current = null; setBusy(undefined); }
  }
  function lostAccess(error: unknown) {
    if (!(error instanceof AdminApiError) || ![401,403].includes(error.status)) return false;
    setTurns([]); setSource(undefined); setNotice(errorText(error));
    if (error.status === 401) onSessionExpired();
    return true;
  }
  async function upload(file: File, signal: AbortSignal) {
    return adminRequest<{ attachmentId: string }>('diagnostics/attachments', {
      method: 'POST', signal, body: file, headers: { 'Content-Type': 'application/octet-stream', 'X-CSRF-Token': csrfToken,
        'X-Log-Format': /\.(txt|log)$/i.test(file.name) ? 'text' : 'jsonl' },
    });
  }
  async function attach(file: File) {
    if (!/\.(zip|jsonl|ndjson|log|txt)$/i.test(file.name) || !file.size || file.size > 64 * 1024 * 1024) {
      setNotice('支持 ZIP、JSONL、NDJSON、LOG 和 TXT，文件上限 64 MiB。'); return;
    }
    if (busy === 'reading') stop();
    const current = start('uploading');
    try {
      const attached = await upload(file, current.signal);
      if (!current.signal.aborted) { setSource({ ...attached, file }); setTurns([]); }
    } catch (error) {
      if (!current.signal.aborted && !lostAccess(error)) setNotice(errorText(error));
    } finally { finish(current); }
  }
  async function submit(value: string) {
    const question = value.trim();
    if (!question || controller.current) return;
    const key = ++sequence.current;
    const history = turns.filter(t => t.answer).slice(-4).map(t => ({ question: t.question, answer: t.answer!.slice(0, 1500) }));
    setTurns(items => [...items, { key, question }]); setInput('');
    const respond = (answer: string) => setTurns(items => items.map(t => t.key === key ? { ...t, answer } : t));
    if (!source) { respond('当前对话里没有日志，查不到。'); return; }
    const current = start('reading');
    const ask = (selected: Source) => {
      const payload: DiagnosticTurn = { question, history, ...('log' in selected ? { logId: selected.log.logId } : { attachmentId: selected.attachmentId }) };
      return adminRequest<DiagnosticResult>('diagnostics/turn', { method: 'POST', signal: current.signal,
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken }, body: JSON.stringify(payload) });
    };
    try {
      let result;
      try { result = await ask(source); }
      catch (error) {
        if (!(error instanceof AdminApiError) || error.code !== 'DIAGNOSTICS_ATTACHMENT_EXPIRED' || !('file' in source)) throw error;
        const fresh = { ...await upload(source.file, current.signal), file: source.file };
        if (current.signal.aborted) return;
        setSource(fresh); result = await ask(fresh);
      }
      if (!current.signal.aborted) respond(result.answer);
    } catch (error) {
      if (!current.signal.aborted && !lostAccess(error)) respond(errorText(error));
    } finally { finish(current); }
  }
  function stop() {
    controller.current?.abort(); controller.current = null; setBusy(undefined);
    setTurns(items => items.map(t => t.answer ? t : { ...t, answer: '已停止。' }));
  }
  const items = turns.flatMap(t => [
    { key: 'q' + t.key, role: 'user', content: t.question },
    { key: 'a' + t.key, role: 'ai', content: t.answer ?? '正在查日志…' },
  ]);
  const name = source && ('log' in source ? 'logs-' + source.log.logDate + '.zip' : source.file.name);
  return <section className={'diagnostics-panel' + (dragging ? ' is-dragging' : '')} hidden={!open} aria-label="日志对话"
    onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); onClose(); } }}
    onDragEnter={e => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); dragDepth.current++; setDragging(true); } }}
    onDragOver={e => { if (e.dataTransfer.types.includes('Files')) e.preventDefault(); }}
    onDragLeave={e => { e.preventDefault(); if (--dragDepth.current <= 0) { dragDepth.current = 0; setDragging(false); } }}
    onDrop={e => { e.preventDefault(); dragDepth.current = 0; setDragging(false);
      const file = e.dataTransfer.files[0]; if (file) void attach(file); }}>
    <header className="diagnostics-header">
      <h2 ref={title} tabIndex={-1}>排障助手</h2>
      <Button type="text" size="small" aria-label="收起排障助手" onClick={onClose}>收起</Button>
    </header>
    {name && <div className="diagnostics-material"><Icon name="logs" /><span>{name}</span></div>}
    <div className="diagnostics-history" role="log" aria-label="日志对话记录" aria-busy={busy === 'reading'}>
      {items.length ? <Bubble.List items={items} role={roles} autoScroll styles={{ root: { height: '100%' } }} /> :
        <div className="diagnostics-welcome">{name ? '可以直接问这份日志里的事。' :
          <Button type="text" onClick={() => filePicker.current?.click()}><Icon name="plus" />拖入或添加日志</Button>}</div>}
    </div>
    <div className="diagnostics-composer">
      {notice && <span role="alert">{notice}</span>}
      {busy === 'uploading' && <span role="status">正在读取日志…</span>}
      <input type="file" ref={filePicker} hidden accept={extensions} onChange={e => {
        const file = e.currentTarget.files?.[0]; e.currentTarget.value = ''; if (file) void attach(file);
      }} />
      <Sender value={input} onChange={v => setInput(v.slice(0, 1500))} onSubmit={v => void submit(v)}
        loading={busy === 'reading'} onCancel={stop} aria-label="输入问题" placeholder="输入问题" autoSize={{ minRows: 1, maxRows: 4 }}
        prefix={<Button type="text" size="small" title="添加日志" aria-label="添加日志附件" onClick={() => filePicker.current?.click()}><Icon name="plus" /></Button>}
        suffix={(_, { components: { SendButton, LoadingButton } }) => busy === 'reading' ?
          <LoadingButton aria-label="停止回答" /> : <SendButton disabled={!input.trim() || Boolean(busy)} aria-label="发送问题" />} />
    </div>
  </section>;
}
