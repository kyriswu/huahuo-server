import { Alert, Button, InputNumber, Space, Spin, Switch } from 'antd';
import { useEffect, useState } from 'react';
import { canonical, maxCount, maxTimes, planIssue, platformNames, totals,
  type Plan, type PlatformPlan, type Settings } from '../../../src/modules/collection-config/plan';
import { Icon } from '../icons';
import { AdminApiError, adminRequest, useAdminRead } from '../session';
import { ProviderSelection } from './providers';
import { TopicSelection } from './topics';
import './style.css';

const path = 'collection-config';
type Props = {editable: boolean; csrfToken: string; onSessionExpired: () => void; onDirtyChange: (value: boolean) => void};

const messages: Record<string,string> = {
  COLLECTION_TIME_INVALID: '请填写完整的采集时间，同一天的时间不能重复。',
  COLLECTION_COUNT_INVALID: '每轮数量须为 1 至 1,000 的整数。',
  COLLECTION_PROVIDER_INVALID: '供应商组合不支持当前采集流程，请检查各平台的供应商设置。',
  COLLECTION_TOPIC_DISABLED: '有已停用的主题，请刷新后重新选择。',
  COLLECTION_STALE: '标签或计划已被修改。本次未保存，请重新加载最新配置。',
};

function Schedule({plan, editable, update, perDay}: {
  plan: Plan; editable: boolean; update: (next: Plan) => void; perDay: number;
}) {
  const {times} = plan;
  function add() {
    const hour = Array.from({length:24}, (_,i) => String((i+8)%24).padStart(2,'0') + ':00').find(t => !times.includes(t));
    if (hour) update({...plan, times: [...times, hour]});
  }
  return <div className="surface collection-schedule">
    <div><label>采集总开关</label>
      <Space><Switch aria-label="采集总开关" checked={plan.enabled} disabled={!editable} onChange={enabled => update({...plan,enabled})} />
        {plan.enabled ? '已开启' : '已关闭'}</Space>
    </div>
    <div><label>每日开始时间 <small>北京时间</small></label>
      <Space wrap>{times.map((t,i) => <span key={i} className="collection-time">
        <input type="time" required aria-label={'开始时间 ' + (i+1)} disabled={!editable} value={t}
          onChange={e => update({...plan, times: times.map((old,j) => j===i ? e.target.value : old)})} />
        {editable && times.length > 1 && <button type="button" aria-label={'移除时间 ' + (i+1)}
          onClick={() => update({...plan, times: times.filter((_,j)=>i!==j)})}>×</button>}
      </span>)}
        {editable && <Button type="dashed" icon={<Icon name="plus" />} disabled={times.length >= maxTimes} onClick={add}>添加时间</Button>}
      </Space>
    </div>
    <div><label>每日计划上限</label>
      <div className="collection-total"><strong>{perDay.toLocaleString('zh-CN')}</strong> 条 / 天</div>
    </div>
  </div>;
}

function Editor({initial, editable, csrfToken, onSessionExpired, onDirtyChange, reload}: Props & {initial: Settings; reload: () => void}) {
  const [saved, setSaved] = useState(initial);
  const [plan, setPlan] = useState(saved.plan);
  const [index, setIndex] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const dirty = JSON.stringify(canonical(plan)) !== JSON.stringify(saved.plan);
  const current = plan.platforms[index]!;
  const stats = totals(plan, saved.topics);
  const row = stats.rows[index]!;
  const issue = planIssue(plan, saved);
  const canEdit = editable && !busy;
  useEffect(() => {
    onDirtyChange(dirty);
    function warn(event: BeforeUnloadEvent) { event.preventDefault(); event.returnValue = true; }
    if (dirty) window.addEventListener('beforeunload', warn);
    return () => { onDirtyChange(false); window.removeEventListener('beforeunload', warn); };
  }, [dirty, onDirtyChange]);
  function update(next: Plan) {
    setPlan(next); setNotice('');
  }
  function platformChange(changes: Partial<PlatformPlan>) {
    update({...plan, platforms: plan.platforms.map((p,i) => i === index ? {...p,...changes} : p)});
  }
  async function submit() {
    if (!canEdit || !dirty || issue) return;
    setBusy(true); setError('');
    try {
      const data = await adminRequest<Settings>(path, {method: 'PUT',
        headers: {'Content-Type':'application/json','X-CSRF-Token':csrfToken},
        body: JSON.stringify({revision: saved.revision, plan}),
      });
      setSaved(data); setPlan(data.plan); setNotice('已保存采集时间、各平台的供应商和主题配置。');
    } catch (cause) {
      if (cause instanceof AdminApiError && cause.status === 401) onSessionExpired();
      else if (cause instanceof AdminApiError && cause.status === 403) setError('当前账号没有保存权限，请重新登录。');
      else setError((cause instanceof AdminApiError && messages[cause.code ?? '']) || '保存未完成，请检查配置或重新加载。');
    } finally { setBusy(false); }
  }
  function refresh() {
    if (!dirty || window.confirm('重新加载将放弃本次未保存的修改，确认继续？')) reload();
  }
  return <section className="operations-page collection-page">
    <header className="page-heading">
      <div><h1 className="page-title">采集配置</h1>
        <p className="page-description">按平台设置供应商和每轮采集数量。保存后，新任务按新配置执行，已开始的任务沿用原配置。{!editable && '当前账号只读。'}</p></div>
      <Space wrap>
        {dirty && <span className="collection-unsaved">未保存</span>}
        <Button disabled={busy} onClick={refresh} icon={<Icon name="refresh" />}>重新加载</Button>
        {editable && <Button type="primary" disabled={!dirty || !!issue} loading={busy} onClick={submit}>保存配置</Button>}
      </Space>
    </header>
    {error && <Alert type="error" showIcon title={error} />}
    {notice && <Alert type="success" showIcon title={notice} closable onClose={()=>setNotice('')} />}
    <Schedule plan={plan} perDay={stats.perDay} editable={canEdit} update={update} />
    {issue && <Alert type="warning" showIcon title={messages[issue] ?? '请检查平台和主题设置。'} />}
    {plan.enabled && !stats.perRun && <Alert type="warning" showIcon title="尚无可采集的主题。请开启平台，并勾选可用的二级主题。" />}
    <div className="surface collection-platforms">
      <div className="collection-tabs" role="group" aria-label="选择平台">
        {plan.platforms.map((p,i) => <button key={p.platform} type="button" aria-pressed={i === index} onClick={() => setIndex(i)}>
          <span>{platformNames[p.platform]}<i data-enabled={p.enabled} /></span>
          <small>{p.enabled ? '已开启' : '已关闭'} · 已选 {p.topics.length}</small>
        </button>)}
      </div>
      <div className="collection-controls">
        <Space><Switch checked={current.enabled} disabled={!canEdit} aria-label={platformNames[current.platform]+'平台开关'}
          onChange={enabled => platformChange({enabled})} />平台开关</Space>
        <Space>每个主题默认<InputNumber aria-label="平台默认数量" min={1} max={maxCount} precision={0}
          disabled={!canEdit} value={current.defaultCount} onChange={n => platformChange({defaultCount:n ?? 0})} />条 / 轮</Space>
        <span className="collection-muted">本平台每轮 <b>{row.perRun.toLocaleString('zh-CN')}</b> 条{row.paused > 0 && '，已排除 ' + row.paused + ' 个停用主题'}</span>
      </div>
      <ProviderSelection current={current} editable={canEdit} update={providers => platformChange({providers})} />
      <div className="collection-topics-heading">
        <h2>采集主题</h2>
        <span>按二级主题名称搜索，每个主题独立计数。数量留空时使用平台默认值。</span>
      </div>
      <TopicSelection key={current.platform} platform={current} topics={saved.topics} editable={canEdit} update={platformChange} />
    </div>
  </section>;
}

export function CollectionConfigPage(props: Props) {
  const [refresh, setRefresh] = useState(0);
  const result = useAdminRead<Settings>(path, refresh, props.onSessionExpired);
  const reload = () => setRefresh(n=>n+1);
  if (result.error) return <Alert type="error" title={result.error} action={<Button onClick={reload}>重新加载</Button>} />;
  if (!result.data) return <Spin />;
  return <Editor {...props} initial={result.data} reload={reload} />;
}
