import { Alert, Button, Modal, Radio, Skeleton } from 'antd';
import { useCallback, useEffect, useRef, useState } from 'react';
import { AdminApiError, adminRequest } from './session';
import { Pill } from './ui';
import { Icon } from './icons';

interface Source { id:string; label:string; selected:string; available:string[] }
interface Endpoint {
  provider:string; source:string; path:string; label:string;
  outcome:string|null; called:number|null; level:string|null; checked:number|null;
}
interface Snapshot {
  revision:number; workerReady:boolean; providers:Record<string,string>; sources:Source[]; endpoints:Endpoint[];
  platformHealth?:Record<string,{level:string|null;checked:number|null}>;
}
const labels: Record<string,string> = {
  HEALTHY:'健康', DEGRADED:'可用', UNHEALTHY_PARTIAL:'少量可用', UNHEALTHY_ZERO:'基本不可用', UNKNOWN:'暂无数据',
  ERROR:'检查失败', STALE:'已过期', success:'成功', failed:'调用失败', restricted:'内容受限或无效',
};
function status(value:string|null, empty:string, platform=false) {
  if (!value) return <span className="text-console-muted">{empty}</span>;
  const tone = ['HEALTHY','success'].includes(value) ? 'success' : ['failed','UNHEALTHY_ZERO','ERROR'].includes(value)
    ? 'danger' : ['UNHEALTHY_PARTIAL','DEGRADED','STALE'].includes(value) ? 'warning' : 'neutral';
  return <Pill tone={tone}>{platform && value==='DEGRADED' ? '服务降级' : labels[value] ?? '暂无数据'}</Pill>;
}
function time(at:number|null) {
  return at ? <div className="mt-1 text-xs text-console-muted">{new Date(at).toLocaleString('zh-CN',{hour12:false})}</div> : null;
}

export function LinkProvidersPage({editable,csrfToken,onSessionExpired}:{
  editable:boolean; csrfToken:string; onSessionExpired:()=>void;
}) {
  const [data,setData]=useState<Snapshot>();
  const [change,setChange]=useState<{source:Source; target:string; revision:number}>();
  const [error,setError]=useState('');
  const [saving,setSaving]=useState(false);
  const [loading,setLoading]=useState(false);
  const pending=useRef<AbortController|undefined>(undefined);
  const refresh=useCallback(async()=>{
    pending.current?.abort();
    const controller=new AbortController();
    pending.current=controller;
    setLoading(true);
    try {
      const result=await adminRequest<Snapshot>('link-providers',{signal:controller.signal});
      if (!controller.signal.aborted) { setData(result); setError(''); }
    } catch(cause) {
      if(controller.signal.aborted)return;
      if(cause instanceof AdminApiError && cause.status===401)return onSessionExpired();
      setError('无法读取最新配置，请刷新后重试。');
    } finally { if(!controller.signal.aborted)setLoading(false); }
  },[onSessionExpired]);
  useEffect(()=>{
    void refresh();
    const timer=setInterval(()=>{if(!document.hidden)void refresh();},60_000);
    return ()=>{clearInterval(timer);pending.current?.abort();};
  },[refresh]);

  async function save() {
    if(!change||saving)return;
    setSaving(true);
    try {
      await adminRequest('link-providers/'+change.source.id,{method:'PUT',
        headers:{'Content-Type':'application/json','X-CSRF-Token':csrfToken},
        body:JSON.stringify({revision:change.revision,provider:change.target})});
      setChange(undefined);
      await refresh();
    } catch(cause) {
      if(cause instanceof AdminApiError && cause.status===401)return onSessionExpired();
      setChange(undefined);
      setError(cause instanceof AdminApiError && cause.status===409
        ? '配置已被修改，请刷新后重新选择。' : '未能确认切换结果，请刷新配置并检查 Worker 凭据。');
    } finally {setSaving(false);}
  }
  return <>
    <header className="page-heading">
      <div><h1 className="page-title">三方平台配置</h1>
        <p className="page-description">每个来源只使用指定的供应商，接口异常时不会自动切换。</p></div>
      <Button loading={loading} disabled={saving} onClick={()=>void refresh()} icon={<Icon name="refresh" size={16}/>}>刷新</Button>
    </header>
    {error && <Alert type="error" title={error} showIcon/>}
    {!data && loading && <Skeleton active/>}
    {data && <>
      {!data.workerReady && <Alert showIcon type="warning" title="暂无内容 Worker 的配置报告，暂时无法切换。"/>}
      <section className="surface">
        <header className="surface-heading"><h2>来源与供应商</h2><span className="text-xs text-console-muted">{editable?'配置版本 '+data.revision:'只读 · 仅超级管理员可切换'}</span></header>
        {data.sources.map(source=>{
          const alternatives=source.available.filter(id=>id!==source.selected);
          const last=data.endpoints.filter(e=>e.source===source.id && e.called).sort((a,b)=>b.called!-a.called!)[0];
          return <div key={source.id} className="flex items-center gap-3 border-b border-console-line last:border-none p-4">
            <div className="flex-1 min-w-0">
              <strong className="inline-block w-24">{source.label}</strong>{data.providers[source.selected]}
              {data.workerReady&&!source.available.includes(source.selected)&&<Pill tone="warning">未配置凭据</Pill>}
              <div className="mt-1 text-xs text-console-muted">
                {last ? '最近调用 · '+data.providers[last.provider]+' · '+labels[last.outcome!]+' · '+new Date(last.called!).toLocaleString('zh-CN') : '暂无调用'}
                {editable && !alternatives.length && data.workerReady && ' · 暂无可切换的供应商'}
              </div>
            </div>
            {editable && <Button disabled={!alternatives.length||!!error||saving} aria-label={'手动切换'+source.label+'供应商'}
              onClick={()=>setChange({source,target:alternatives[0]!,revision:data.revision})}>手动切换</Button>}
          </div>;
        })}
      </section>
      {Object.entries(data.providers).map(([id,name])=>{
        const platform=data.platformHealth?.[id];
        return <section key={id} className="surface">
        <header className="surface-heading"><h2>{name} {platform?'平台健康与接口调用':'接口健康'}</h2><span className="text-xs text-console-muted">每分钟刷新</span></header>
        {platform && <div className="flex flex-wrap items-center justify-between gap-3 border-b border-console-line p-4">
          <div><strong>官方平台状态</strong>
            <p className="mt-1 text-xs text-console-muted">仅检查平台及其基础服务，各业务接口请参考最近调用结果。</p>
          </div>
          <div>{status(platform.level,'暂无报告',true)}{time(platform.checked)}</div>
        </div>}
        {data.endpoints.filter(e=>e.provider===id).map(e=><div key={e.path}
          className={'grid gap-3 border-b border-console-line last:border-none p-4 items-center '+(platform
            ? 'grid-cols-1 md:grid-cols-[minmax(0,1fr)_11rem]' : 'grid-cols-2 md:grid-cols-[minmax(0,1fr)_11rem_11rem]')}>
          <div className={platform?'':'col-span-2 md:col-span-1'}><strong>{data.sources.find(s=>s.id===e.source)?.label} · {e.label}</strong>
            <div className="font-mono break-all text-xs text-console-muted mt-1">{e.path}</div></div>
          {!platform && <div><span className="text-xs text-console-muted mr-2">官方</span>{status(e.level,id==='justone'?'暂无报告':'未接入')}{time(e.checked)}</div>}
          <div><span className="text-xs text-console-muted mr-2">最近调用</span>{status(e.outcome,'暂无调用')}{time(e.called)}</div>
        </div>)}
      </section>;})}
      <Modal title={'切换'+(change?.source.label??'')+'供应商'} open={!!change} confirmLoading={saving} onOk={save}
        onCancel={()=>{if(!saving)setChange(undefined);}} okText="确认切换" cancelText="取消">
        {change && <>
          <p>当前使用 {data.providers[change.source.selected]}，选择新的供应商</p>
          <Radio.Group className="my-4" value={change.target} onChange={e=>setChange({...change,target:e.target.value})}
            options={change.source.available.filter(id=>id!==change.source.selected).map(value=>({value,label:data.providers[value]}))}/>
          <p>保存后，后续{change.source.label}解析仅使用 {data.providers[change.target]}。执行中的请求和其他来源不受影响。切回时需再次手动操作。</p>
        </>}
      </Modal>
    </>}
  </>;
}
