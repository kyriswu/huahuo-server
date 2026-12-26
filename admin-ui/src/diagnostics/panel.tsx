import { Bubble, Sender } from '@ant-design/x';
import { Button } from 'antd';
import MarkdownIt from 'markdown-it';
import { useEffect, useRef, useState } from 'react';
import type { ClientLogItem } from '../../../src/contracts/client-logs';
import type { InvestigationSource, ThreadView } from '../../../src/contracts/investigation';
import { Icon } from '../icons';
import brandMark from '../brand/brand-mark.svg';
import { AdminApiError, adminRequest } from '../session';
import type { DockPosition } from './launcher';
import { copyDiagnosticShare } from './share-image';
import { AnswerVisuals, Checks } from './visuals';
import './panel.css';

interface Props {
  initialLog?: ClientLogItem;
  devTasks?: boolean;
  open: boolean;
  edge: DockPosition['edge'];
  csrfToken: string;
  onClose: () => void;
  onSessionExpired: () => void;
}
const markdown = new MarkdownIt({ html: false, linkify: false, breaks: true }).disable(['image', 'autolink']);
markdown.validateLink = url => /^https?:\/\//i.test(url);
markdown.renderer.rules.link_open = (tokens,index,options,_env,self) => {
  tokens[index]!.attrSet('target','_blank');
  tokens[index]!.attrSet('rel','noopener noreferrer');
  return self.renderToken(tokens,index,options);
};
const suggestions = [
  { name: '日志与截图', items: [
    { icon: 'audio', text: '这条录音卡在哪一步？' },
    { icon: 'workflow', text: '这批任务为什么失败？' },
    { icon: 'logs', text: '日志里最早的异常是什么？' },
    { icon: 'server', text: '文件上传成功了，为什么找不到资产？' },
    { icon: 'search', text: '截图里的报错是怎么触发的？' },
    { icon: 'phone', text: '录音卡反复断开，在哪一步掉线？' },
  ] },
  { name: '运行监控', items: [
    { icon: 'server', text: '最近 30 分钟哪些接口报错最多？' },
    { icon: 'cpu', text: '哪个节点负载最高？哪些服务占用最多？' },
    { icon: 'workflow', text: '哪些队列积压了？最老的任务等了多久？' },
    { icon: 'database', text: '哪个下游服务变慢了？超时集中在哪一步？' },
    { icon: 'refresh', text: '最近 1 小时有哪些服务重启？为什么？' },
    { icon: 'logs', text: '最近 1 小时出现最多的错误码是什么？' },
  ] },
] as const;

function DiagnosticAnswer({turn, sources, root, action}: {
  turn: ThreadView['turns'][number];
  sources: InvestigationSource[];
  root: string;
  action: React.ReactNode;
}) {
  const { answer = '', flow, charts } = turn;
  const [sharing,setSharing]=useState(false),[notice,setNotice]=useState('');
  return (
    <div className="diagnostics-answer">
      <div className="diagnostics-markdown" dangerouslySetInnerHTML={{__html:markdown.render(answer)}} />
      <AnswerVisuals turn={turn} sources={sources} root={root} />
      {!!flow?.length&&<ol className="diagnostics-flow" aria-label="排查流程">
        {flow.map((step,i)=><li key={i}>{step}</li>)}
      </ol>}
      <Checks checks={turn.checks} />
      <div className="diagnostics-share">
        <Button type="text" size="small" onClick={async () => {
          try {
            await navigator.clipboard.writeText(answer);
            setNotice('已复制文字');
          } catch { setNotice('复制失败，请选中回答后复制'); }
        }}>复制文字</Button>
        <Button type="text" size="small" icon={<Icon name="copy" size={14}/>} disabled={sharing}
          onClick={async()=>{
            setSharing(true);
            try {setNotice(await copyDiagnosticShare(answer, flow, charts));}
            catch {setNotice('暂时无法生成图示');}
            finally {setSharing(false);}
          }} title={turn.images?.length ? '只复制结论、图表和流程，不含原始截图' : '复制排障结果图片'}>复制图示</Button>
        {action}
      </div>
      {notice && <span className="diagnostics-notice" role="status">{notice}</span>}
    </div>
  );
}
const blank: ThreadView = { sources: [], turns: [] };
const roles = {
  user: {
    placement: 'end' as const,
    shape: 'corner' as const,
    styles: { root: { paddingBlock: '4px 12px' }, content: { background: 'var(--primary-soft)', color: 'var(--primary-hover)', whiteSpace: 'pre-wrap' as const } },
  },
  ai: {
    placement: 'start' as const,
    variant: 'borderless' as const,
    styles: { root: { paddingInlineEnd: 0 }, content: { padding: 0, width: '100%' } },
  },
};
const errors: Record<string, string> = {
  ADMIN_FORBIDDEN: '当前账号的日志读取权限已失效。',
  DIAGNOSTICS_TURN_UNAVAILABLE: '请从已完成的排障回答创建任务。',
  DIAGNOSTICS_DEV_UNAVAILABLE: '研发平台暂时不可用，请稍后重试。',
  DIAGNOSTICS_RUNNING: '这条消息还在调查中。',
  DIAGNOSTICS_BUSY: '排查服务正忙，请稍后再试。',
  DIAGNOSTICS_THREAD_LIMIT: '这次对话已添加 12 份附件。',
  DIAGNOSTICS_ARCHIVE_INVALID: '读不到这个文件的内容。',
  DIAGNOSTICS_ARCHIVE_LIMIT: '文件太大，暂时读不到。',
};
const currentKey = 'huahuo.diagnostics.thread.v3';
function newId() {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 15) | 64;
  bytes[8] = (bytes[8]! & 63) | 128;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}
function threadId(log?: ClientLogItem) {
  const key = log ? currentKey + '.' + log.logId : currentKey;
  const id = sessionStorage.getItem(key) || newId();
  sessionStorage.setItem(key, id);
  sessionStorage.setItem(currentKey, id);
  return id;
}
async function imageBody(file: File) {
  const bitmap = await createImageBitmap(file);
  try {
    const scale = Math.min(1, 2100 / Math.max(bitmap.width, bitmap.height));
    if (scale === 1 && file.size <= 2_200_000 && ['image/png', 'image/jpeg'].includes(file.type)) return file;
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext('2d');
    if (!context) throw Error();
    context.fillStyle = '#fff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.84));
    if (!blob || blob.size > 2_200_000) throw Error();
    return blob;
  } finally {
    bitmap.close();
  }
}

export default function DiagnosticsPanel({ initialLog, open, edge, csrfToken, onClose, onSessionExpired, devTasks }: Props) {
  const [thread, setThread] = useState(() => threadId(initialLog));
  const [data, setData] = useState<ThreadView>(blank),
    [input, setInput] = useState(''),
    [busy, setBusy] = useState(false);
  const [taskLinks, setTaskLinks] = useState<Record<string, string>>({});
  const [category, setCategory] = useState(0);
  const [ready, setReady] = useState(false),
    [notice, setNotice] = useState(''),
    [drag, setDrag] = useState(false);
  const inputRef = useRef<React.ComponentRef<typeof Sender>>(null);
  const history = useRef<React.ComponentRef<typeof Bubble.List>>(null);
  const picker = useRef<HTMLInputElement>(null),
    title = useRef<HTMLHeadingElement>(null),
    depth = useRef(0);
  const lifetime = useRef(new AbortController()),
    editing = useRef(false),
    requestVersion = useRef(0);
  const root = 'diagnostics/threads/' + thread,
    running = data.turns.at(-1)?.answer === undefined && Boolean(data.turns.length);
  const expired = useRef(onSessionExpired);
  expired.current = onSessionExpired;
  const initial = useRef<InvestigationSource | undefined>(
    initialLog ? { kind: 'log', id: initialLog.logId, name: 'logs-' + initialLog.logDate + '.zip' } : undefined,
  );
  const request = async (path: string, body: unknown, signal: AbortSignal) =>
    adminRequest<ThreadView>(root + path, {
      method: 'POST',
      signal,
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
      body: JSON.stringify(body),
    });
  function failure(error: unknown) {
    if (error instanceof AdminApiError && [401, 403].includes(error.status)) {
      setData(blank);
      setReady(false);
      if (error.status === 401) expired.current();
    }
    setNotice((error instanceof AdminApiError && error.code && errors[error.code]) || '暂时连接不上排查助手。');
  }
  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    editing.current = false;
    setBusy(false);
    setTaskLinks({});
    setCategory(0);
    setReady(false);
    setData(blank);
    setNotice('');
    const log = initial.current;
    async function load() {
      try {
        let view = await adminRequest<ThreadView>(root, { signal: controller.signal });
        if (log && !view.sources.some((s) => s.id === log.id))
          view = await adminRequest<ThreadView>(root + '/sources', {
            method: 'POST',
            signal: controller.signal,
            headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
            body: JSON.stringify(log),
          });
        if (!controller.signal.aborted) {
          setData(view);
          setReady(true);
        }
      } catch (error) {
        if (!controller.signal.aborted) failure(error);
      }
    }
    void load();
    return () => controller.abort();
  }, [root, csrfToken]);
  useEffect(() => {
    if (open) title.current?.focus({ preventScroll: true });
  }, [open]);
  const lastTurnId = data.turns.at(-1)?.id;
  useEffect(() => {
    if (!open || running || !lastTurnId) return;
    const frame = requestAnimationFrame(() => {
      history.current?.scrollTo({ key: 'q' + lastTurnId, behavior: 'instant', block: 'start' });
    });
    return () => cancelAnimationFrame(frame);
  }, [open, running, lastTurnId]);
  useEffect(() => {
    if (!open || !running) return;
    const c = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      const version = requestVersion.current;
      try {
        const v = await adminRequest<ThreadView>(root, { signal: c.signal });
        if (!c.signal.aborted && version === requestVersion.current && !editing.current) {
          setData(v);
          setNotice('');
        }
      } catch (error) {
        if (!c.signal.aborted && error instanceof AdminApiError && [401, 403].includes(error.status)) failure(error);
      }
      if (!c.signal.aborted) timer = setTimeout(() => void poll(), 1200);
    }
    void poll();
    return () => {
      c.abort();
      clearTimeout(timer);
    };
  }, [open, running, root]);
  async function change(fn: (s: AbortSignal) => Promise<void>) {
    if (editing.current) return;
    editing.current = true;
    requestVersion.current++;
    setBusy(true);
    setNotice('');
    const signal = lifetime.current.signal;
    try {
      await fn(signal);
    } catch (error) {
      if (!signal.aborted) failure(error);
    } finally {
      if (!signal.aborted) {
        editing.current = false;
        setBusy(false);
      }
    }
  }
  function attach(files: File[]) {
    if (!ready || running || !files.length) return;
    void change(async (signal) => {
      for (const file of files) {
        const isImage = /\.(?:png|jpe?g|webp)$/i.test(file.name) || /^image\/(?:png|jpeg|webp)$/.test(file.type);
        if (
          !file.size ||
          file.size > 64 * 1024 * 1024 ||
          (!isImage && !/\.(zip|jsonl|ndjson|log|txt)$/i.test(file.name))
        ) {
          setNotice('可添加日志压缩包、文本日志或截图，单个文件上限 64 MiB。');
          continue;
        }
        const body = isImage ? await imageBody(file) : file;
        const result = await adminRequest<{ attachmentId: string }>('diagnostics/attachments', {
          method: 'POST',
          signal,
          body,
          headers: {
            'Content-Type': 'application/octet-stream',
            'X-CSRF-Token': csrfToken,
            'X-Log-Format': isImage ? 'image' : /\.(log|txt)$/i.test(file.name) ? 'text' : 'jsonl',
          },
        });
        const v = await request(
          '/sources',
          { kind: isImage ? 'image' : 'file', id: result.attachmentId, name: file.name.slice(0, 128) || '截图' },
          signal,
        );
        if (!signal.aborted) setData(v);
      }
    });
  }
  function submit(value: string) {
    const question = value.trim();
    if (!question || running || !ready) return;
    const id = newId();
    void change(async (signal) => {
      const message = { id, question, sources: [] };
      let v: ThreadView;
      try {
        v = await request('/messages', message, signal);
      } catch (error) {
        if (signal.aborted || error instanceof AdminApiError) throw error;
        v = await request('/messages', message, signal);
      }
      if (!signal.aborted) {
        setData(v);
        setInput('');
      }
    });
  }
  function createDevTask(turnId: string) {
    void change(async signal => {
      const { url } = await adminRequest<{ taskId: string; url: string }>(root + '/dev-tasks', {
        method: 'POST', signal,
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
        body: JSON.stringify({ turnId }),
      });
      if (!signal.aborted) setTaskLinks(links => ({ ...links, [turnId]: url }));
    });
  }
  const items = data.turns.flatMap((t) => [
    { key: 'q' + t.id, role: 'user', content: t.question },
    {
      key: 'a' + t.id,
      role: 'ai',
      content: t.answer ? (
        <DiagnosticAnswer turn={t} root={root} sources={data.sources} action={
          devTasks && t.answer !== '已停止。' && (taskLinks[t.id] ? (
            <a href={taskLinks[t.id]} target="_blank" rel="noopener noreferrer">查看研发任务并审批</a>
          ) : (
            <Button type="text" size="small" icon={<Icon name="workflow" size={15}/>} disabled={busy || !ready} onClick={() => createDevTask(t.id)}>
              创建研发任务
            </Button>
          ))
        } />
      ) : (
        <span className="diagnostics-progress">{t.progress ?? '正在查…'}</span>
      ),
    },
  ]);
  return (
    <section
      className={'diagnostics-panel' + (drag ? ' is-dragging' : '')}
      data-edge={edge}
      hidden={!open}
      aria-label="排障对话"
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.stopPropagation();
          onClose();
        }
      }}
      onPaste={(e) => {
        const files = Array.from(e.clipboardData.files);
        if (files.length) {
          e.preventDefault();
          attach(files);
        }
      }}
      onDragEnter={(e) => {
        if (e.dataTransfer.types.includes('Files')) {
          e.preventDefault();
          depth.current++;
          setDrag(true);
        }
      }}
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes('Files')) e.preventDefault();
      }}
      onDragLeave={(e) => {
        e.preventDefault();
        if (--depth.current <= 0) {
          depth.current = 0;
          setDrag(false);
        }
      }}
      onDrop={(e) => {
        e.preventDefault();
        depth.current = 0;
        setDrag(false);
        attach(Array.from(e.dataTransfer.files));
      }}
    >
      <header className="diagnostics-header">
        <h2 ref={title} tabIndex={-1}>
          <img src={brandMark} width={26} height={26} alt="" />
          排障助手
        </h2>
        <div>
          {(data.turns.length > 0 || data.sources.length > 0) && (
            <Button
              type="text"
              size="small"
              disabled={busy}
              onClick={() => {
                const id = newId();
                initial.current = undefined;
                sessionStorage.setItem(currentKey, id);
                setInput('');
                setThread(id);
              }}
            >
              <Icon name="plus" size={15} />新对话
            </Button>
          )}
          <Button type="text" size="small" onClick={onClose} aria-label="收起排障助手">
            <Icon name="chevron" size={16} />收起
          </Button>
        </div>
      </header>
      {data.sources.length > 0 && (
        <div className="diagnostics-material">
          {data.sources.map(source => (
            <span className="diagnostics-file" key={source.id} title={source.name}>
              <Icon name={source.kind === 'image' ? 'template' : 'logs'} size={16} />
              <span>{source.name}</span>
            </span>
          ))}
        </div>
      )}
      <div className="diagnostics-history" role="log" aria-label="对话记录" aria-busy={running}>
        {items.length ? (
          <Bubble.List ref={history} items={items} role={roles} autoScroll={running} styles={{ root: { height: '100%' } }} />
        ) : (
          <div className="diagnostics-welcome">
            <div>
              <h3>{data.sources.length ? '想查什么？' : '遇到了什么问题？'}</h3>
              {!data.sources.length && <p>直接提问，或拖入日志和截图</p>}
              <div className="diagnostics-categories" role="group" aria-label="常用问题分类">
                {suggestions.map(({name}, index) => (
                  <button type="button" key={name} aria-pressed={category === index}
                    onClick={() => setCategory(index)}>{name}</button>
                ))}
              </div>
              <div className="diagnostics-suggestions">
                {suggestions[category]!.items.map(({ icon, text }) => (
                  <button key={text} type="button" disabled={!ready || busy}
                    onClick={() => { setInput(text); inputRef.current?.focus(); }}>
                    <Icon name={icon} />{text}<Icon name="right" size={15} />
                  </button>
                ))}
              </div>
            </div>
          </div>
        )}
      </div>
      <div className="diagnostics-composer">
        {notice && <span role="alert">{notice}</span>}
        {busy && !running && <span role="status">正在处理…</span>}
        <input
          type="file"
          multiple
          hidden
          ref={picker}
          accept=".zip,.jsonl,.ndjson,.log,.txt,.png,.jpg,.jpeg,.webp"
          onChange={(e) => {
            const files = Array.from(e.currentTarget.files ?? []);
            e.currentTarget.value = '';
            attach(files);
          }}
        />
        <Sender
          ref={inputRef}
          value={input}
          onChange={(v) => setInput(v.slice(0, 1500))}
          onSubmit={submit}
          loading={running}
          placeholder="描述现象、时间或错误码"
          aria-label="输入问题"
          onCancel={() =>
            void change(async (signal) => {
              const v = await request('/stop', { id: data.turns.at(-1)!.id }, signal);
              if (!signal.aborted) setData(v);
            })
          }
          autoSize={{ minRows: 1, maxRows: 4 }}
          prefix={
            <Button
              type="text"
              size="small"
              disabled={busy || running || !ready}
              aria-label="添加日志或截图"
              title="添加日志或截图"
              onClick={() => picker.current?.click()}
            >
              <Icon name="plus" size={18} />
            </Button>
          }
          suffix={(_, { components: { SendButton, LoadingButton } }) =>
            running ? (
              <LoadingButton aria-label="停止调查" />
            ) : (
              <SendButton disabled={!input.trim() || busy || !ready} aria-label="发送问题" />
            )
          }
        />
      </div>
    </section>
  );
}
