import type { Operation } from '../../../src/integrations/data-providers/catalog';
import { providersConfigured, sameProviders, validProviders } from '../../../src/modules/data-providers/collection';
import { ProviderSelection, type CollectionSelection } from './collection';
import { labels, Monitoring, Vendors } from './monitoring';
import { Alert, Button, Modal, Radio, Skeleton, Tabs } from 'antd';
import { useCallback, useEffect, useRef, useState } from 'react';
import { AdminApiError, adminRequest } from '../session';
import { Pill } from '../ui';
import { Icon } from '../icons';
import { CollectionPlan } from './plan';
import { CallRecords } from './call-records';
import './collection.css';

export const providerTabs = [
  {key:'link-providers',label:'业务配置'},
  {key:'link-providers/plan',label:'采集计划'},
  {key:'link-providers/vendors',label:'供应商管理'},
  {key:'link-providers/monitoring',label:'调用监控'},
  {key:'link-providers/calls',label:'调用记录'},
];

interface Source { id:string; label:string; selected:string; available:string[] }
interface AccessSource extends Omit<Source,'selected'> {
  mode:'lookup'|'local-first'|'local'|'original'|'unverified';
  selected:string|null;
  lastCall:{provider:string; outcome:'success'|'failed'; called:number}|null;
}
const purposes = {import:'链接解析',access:'链接管理'};
type Purpose = keyof typeof purposes;
type ProviderCell = {purpose:'import';source:Source} | {purpose:'access';source?:AccessSource};
interface Change { purpose:Purpose; source:Source; target:string; revision:number }
interface Endpoint {
  provider:string; source:string; path:string; label:string;
  health:'NORMAL'|'ABNORMAL'|'UNKNOWN'; outcome:string|null; called:number|null; level:string|null; checked:number|null;
}
interface CollectionChange extends CollectionSelection { revision:number }
export type Observation = Operation & Endpoint & {
  today:{calls:number;success:number;failed:number;restricted:number;averageMs:number|null}|null;
};
export interface Snapshot {
  collectionSources:CollectionSelection[]; collectionConfigured:string[]|null; configured:string[]|null;
  date:string; operations:Observation[];
  revision:number; workerReady:boolean; providers:Record<string,string>; sources:Source[]; endpoints:Endpoint[];
  accessSources?:AccessSource[];
  platformHealth?:Record<string,{level:string|null;checked:number|null}>;
}
const dataXNotes:Record<string,string> = {
  bilibili:'仅支持单 P，取音轨后交给 FunASR 转写。多 P 稿件将停止导入，避免重复写入第一集。',
  wechat_channels:'支持 weixin.qq.com/sph/ 分享链接。直接使用 DataXAPI 逐字稿，不重复提交 FunASR。暂不支持预览页和二维码页。',
  wechat:'支持图文和文字文章，暂不支持纯音频、纯视频。',
};
function accessMethod(source?:AccessSource) {
  switch (source?.mode) {
    case 'local': return <>本地生成<p className="mt-1 text-xs text-console-muted">按作品 ID 和分 P 打开，无需调用供应商。</p></>;
    case 'original': return <>使用原链接<p className="mt-1 text-xs text-console-muted">保留公众号分享参数，无需调用供应商。</p></>;
    case 'unverified': return <><Pill tone="warning">暂不支持</Pill><p className="mt-1 text-xs text-console-muted">暂时无法核验视频号页面内容。</p></>;
    default: return <span className="text-console-muted">暂无原文访问配置</span>;
  }
}

export function DataProvidersPage({editable,csrfToken,onSessionExpired,tab,planDirty,onDirtyChange}:{
  editable:boolean; csrfToken:string; onSessionExpired:()=>void;
  tab:string; planDirty:boolean; onDirtyChange:(dirty:boolean)=>void;
}) {
  const showPlan=tab==='link-providers/plan';
  const showCalls=tab==='link-providers/calls';
  const [collection,setCollection]=useState<CollectionChange>();
  const [notice,setNotice]=useState('');
  const [data,setData]=useState<Snapshot>();
  const [change,setChange]=useState<Change>();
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
    if(showCalls)return;
    void refresh();
    const timer=setInterval(()=>{if(!document.hidden)void refresh();},60_000);
    return ()=>{clearInterval(timer);pending.current?.abort();};
  },[refresh,showCalls]);

  // A periodic refresh may replace the snapshot while the confirmation is open.
  const current=change && (change.purpose==='access' ? data?.accessSources : data?.sources)
    ?.find(source=>source.id===change.source.id);
  const canSave=editable && !error && data?.workerReady && change && data.revision===change.revision &&
    current?.selected===change.source.selected && current.available.includes(change.target);
  const previous=data?.collectionSources.find(item=>item.platform===collection?.platform);
  const ready=!!(data?.collectionConfigured && collection && providersConfigured(collection.providers,data.collectionConfigured));
  const unchanged=!!(collection && previous && sameProviders(previous.providers,collection.providers));
  const canSaveCollection=!!(collection && editable && !error && ready && !unchanged &&
    collection.revision===data?.revision && validProviders(collection.platform,collection.providers));

  async function saveCollection() {
    if (!collection || saving || !canSaveCollection) return;
    setSaving(true);
    try {
      await adminRequest('link-providers/collection/'+collection.platform,{method:'PUT',
        headers:{'Content-Type':'application/json','X-CSRF-Token':csrfToken},
        body:JSON.stringify({revision:collection.revision,providers:collection.providers})});
      setCollection(undefined);
      setNotice('已更新'+data?.sources.find(item=>item.id===collection.platform)?.label+'采集供应商。');
      await refresh();
    } catch(cause) {
      if(cause instanceof AdminApiError && cause.status===401)return onSessionExpired();
      setCollection(undefined);
      setError(cause instanceof AdminApiError && cause.status===409 ?
        '配置已被修改，请刷新后重新选择。':'未能保存采集供应商，请刷新并检查采集 Worker 凭据。');
    } finally { setSaving(false); }
  }

  async function save() {
    if(!change||saving||!canSave)return;
    setSaving(true);
    try {
      const path=change.purpose==='access' ? 'link-providers/access/' : 'link-providers/';
      await adminRequest(path+change.source.id,{method:'PUT',
        headers:{'Content-Type':'application/json','X-CSRF-Token':csrfToken},
        body:JSON.stringify({revision:change.revision,provider:change.target})});
      setChange(undefined);
      setNotice('已更新'+change.source.label+purposes[change.purpose]+'供应商。');
      await refresh();
    } catch(cause) {
      if(cause instanceof AdminApiError && cause.status===401)return onSessionExpired();
      setChange(undefined);
      setError(cause instanceof AdminApiError && cause.status===409
        ? '配置已被修改，请刷新后重新选择。' : '未能确认'+change.source.label+purposes[change.purpose]+'的切换结果，请刷新配置并检查 Worker 凭据。');
    } finally {setSaving(false);}
  }

  function providerCell(snapshot:Snapshot,{purpose,source}:ProviderCell) {
    if (!source?.selected) return accessMethod(purpose==='access' ? source : undefined);
    if (purpose==='access' && source.mode!=='lookup' && source.mode!=='local-first') return accessMethod(source);
    const selected=source.selected;
    const alternatives=source.available.filter(id=>id!==selected);
    const name=snapshot.providers[selected];
    const last=purpose==='access' ? source.lastCall
      : snapshot.endpoints.filter(e=>e.source===source.id && e.called).sort((a,b)=>b.called!-a.called!)[0];
    const note=purpose==='access' ? (source.mode==='local-first' ? '优先本地生成，需要新地址时才查询供应商。' : '优先核验已有分享链接。')
      : selected==='dataxapi' && dataXNotes[source.id];
    return <>
      <div className="flex items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium">{name}</span>
          {snapshot.workerReady&&!source.available.includes(selected)&&<Pill tone="warning">未配置凭据</Pill>}
        </div>
        {editable && <Button disabled={!snapshot.workerReady||!alternatives.length||!!error||saving}
          aria-label={'切换'+source.label+purposes[purpose]+'供应商'}
          onClick={()=>{setNotice('');setChange({purpose,source:{...source,selected},target:alternatives[0]!,revision:snapshot.revision});}}>手动切换</Button>}
      </div>
      {note && <p className="mt-1 text-xs text-console-muted">{note}</p>}
      <p className="mt-1 text-xs text-console-muted">
        {last?.called && last.outcome ? <>最近调用 · {snapshot.providers[last.provider]} · {labels[last.outcome]} · {new Date(last.called).toLocaleString('zh-CN',{hour12:false})}</> : '暂无调用'}
        {editable && !alternatives.length && snapshot.workerReady && ' · 暂无可切换的供应商'}
      </p>
    </>;
  }
  return <>
    <header className="page-heading">
      <div><h1 className="page-title">三方平台配置</h1>
        <p className="page-description">统一设置采集计划和各业务的供应商。</p></div>
      {!showPlan && !showCalls && <Button loading={loading} disabled={saving} onClick={()=>void refresh()} icon={<Icon name="refresh" size={16}/>}>刷新</Button>}
    </header>
    <Tabs style={{minWidth:0}} activeKey={tab} onChange={key=>{window.location.hash=key;}} tabBarGutter={22}
      items={providerTabs.map(item=>item.key==='link-providers/plan' && planDirty ?
        {...item,label:<span>采集计划 <span className="collection-unsaved" aria-label="未保存">●</span></span>}:item)}/>
    {/* Only load the topic dictionary on demand. Keep an edited plan mounted across tabs. */}
    {(showPlan || planDirty) && <div hidden={!showPlan}>
      <CollectionPlan editable={editable} csrfToken={csrfToken} onSessionExpired={onSessionExpired} onDirtyChange={onDirtyChange}/>
    </div>}
    {showCalls && <CallRecords editable={editable} csrfToken={csrfToken} onSessionExpired={onSessionExpired}/>}
    {!showPlan && !showCalls && error && <Alert type="error" title={error} showIcon/>}
    {!showPlan && !showCalls && !data && loading && <Skeleton active/>}
    {data && <>
      {tab==='link-providers' && <>
      {notice && !error && <Alert type="success" title={notice} showIcon closable onClose={()=>setNotice('')}/>}
      {!data.collectionConfigured && <Alert showIcon type="warning" title="采集 Worker 暂无远程采集凭据报告，暂时无法切换采集供应商。"/>}
      {!data.workerReady && <Alert showIcon type="warning" title="解析 Worker 暂无凭据报告，链接解析与链接管理只读。"/>}
      <section className="surface">
        <header className="surface-heading">
          <div><h2>来源与供应商</h2>
            <p className="mt-1 text-xs text-console-muted">各模块独立选择供应商。<a className="text-console-accent underline underline-offset-2" href="#link-providers/plan">设置采集计划</a></p>
          </div>
          <span className="text-xs text-console-muted">{editable?'配置版本 '+data.revision:'只读 · 仅超级管理员可切换'}</span>
        </header>
        <table className="block w-full table-fixed text-left md:table" aria-label="各来源的采集、链接解析与链接管理供应商">
          <thead className="hidden bg-[var(--table-head)] text-xs text-console-muted md:table-header-group">
            <tr>
              <th scope="col" className="w-28 px-4 py-3 font-medium">内容来源</th>
              <th scope="col" className="px-4 py-3 font-medium">内容采集</th>
              <th scope="col" className="px-4 py-3 font-medium">链接解析（资产导入）</th>
              <th scope="col" className="px-4 py-3 font-medium">链接管理（原文访问）</th>
            </tr>
          </thead>
          <tbody className="block md:table-row-group">
            {data.sources.map(source=>{
              const plan=data.collectionSources.find(item=>item.platform===source.id);
              const access=data.accessSources?.find(row=>row.id===source.id);
              return <tr key={source.id} className="block border-b border-console-line last:border-none md:table-row">
                <th scope="row" className="block bg-[var(--table-head)] px-4 py-3 font-semibold md:table-cell md:bg-transparent">{source.label}</th>
                <td className="block px-4 py-3 align-top md:table-cell">
                  <div className="mb-1 text-xs text-console-muted md:hidden">内容采集</div>
                  {plan ? <>
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
                        {(['search','detail','fallback','media'] as const).map(key=>{
                          if(key==='media'&&plan.platform!=='bilibili')return null;
                          const id=plan.providers[key];
                          return <div key={key} className="contents">
                            <span className="text-console-muted">{{search:'搜索',detail:'详情',fallback:'备用详情',media:'独立取流'}[key]}</span>
                            <span>{id?data.providers[id]:key==='fallback'&&plan.providers.autoSwitch?'自动选择':'未启用'}</span>
                          </div>;
                        })}
                        <span className="text-console-muted">自动切换</span>
                        <span>{plan.providers.autoSwitch?'已开启':'已关闭'}</span>
                      </div>
                      {editable && <Button aria-label={'配置'+source.label+'采集供应商'}
                        disabled={!data.collectionConfigured?.length||!!error||saving}
                        onClick={()=>{setNotice('');setCollection({...plan,revision:data.revision});}}>配置</Button>}
                    </div>
                    {data.collectionConfigured && !providersConfigured(plan.providers,data.collectionConfigured) &&
                      <Pill tone="warning">缺少采集凭据</Pill>}
                  </> : <span className="text-console-muted">未接入采集</span>}
                </td>
                <td className="block border-t border-console-line px-4 py-3 align-top md:table-cell md:border-t-0 md:border-l">
                  <div className="mb-1 text-xs text-console-muted md:hidden">链接解析（资产导入）</div>
                  {providerCell(data,{purpose:'import',source})}
                </td>
                <td className="block border-t border-console-line px-4 py-3 align-top md:table-cell md:border-t-0 md:border-l">
                  <div className="mb-1 text-xs text-console-muted md:hidden">链接管理（原文访问）</div>
                  {providerCell(data,{purpose:'access',source:access})}
                </td>
              </tr>;
            })}
          </tbody>
        </table>
      </section>
      </>}
      {tab==='link-providers/vendors' && <Vendors data={data}/>}
      {tab==='link-providers/monitoring' && <Monitoring data={data}/>}
      <Modal title={collection && '配置'+data.sources.find(s=>s.id===collection.platform)?.label+'采集供应商'}
        open={!!collection} confirmLoading={saving} okButtonProps={{disabled:!canSaveCollection}} onOk={saveCollection}
        onCancel={()=>{if(!saving)setCollection(undefined);}} okText="保存配置" cancelText="取消">
        {collection && <>
          <ProviderSelection current={collection} available={data.collectionConfigured??[]}
            update={providers=>setCollection({...collection,providers})}/>
          <p className="mt-3">新领取的采集任务使用此配置。更换搜索供应商或修改自动切换设置后，搜索从第一页开始。</p>
          {collection.revision!==data.revision ? <Alert type="warning" title="配置版本已变化，请关闭后重新选择。"/> :
            !ready && <Alert type="warning" title="采集 Worker 缺少所选供应商的凭据。"/>}
        </>}
      </Modal>
      <Modal title={change && '切换'+change.source.label+purposes[change.purpose]+'供应商'} open={!!change}
        confirmLoading={saving} okButtonProps={{disabled:!canSave}} onOk={save}
        onCancel={()=>{if(!saving)setChange(undefined);}} okText="确认切换" cancelText="取消">
        {change && <>
          <p>当前使用 {data.providers[change.source.selected]}，选择新的供应商</p>
          <Radio.Group className="my-4" value={change.target} onChange={e=>setChange({...change,target:e.target.value})}
            options={change.source.available.filter(id=>id!==change.source.selected).map(value=>({value,label:data.providers[value]}))}/>
          {change.purpose==='import'&&change.target==='dataxapi'&&dataXNotes[change.source.id]&&
            <Alert className="mb-3" showIcon type="warning" title={dataXNotes[change.source.id]}/>}
          {change.purpose==='access'
            ? <p>保存后，{change.source.label}原文需要从供应商获取新链接时，仅调用 {data.providers[change.target]}。仍可用的链接继续使用，资产导入和内容采集不受影响。</p>
            : <p>保存后，新执行的{change.source.label}资产导入任务使用 {data.providers[change.target]}。原文访问和内容采集不受影响。</p>}
          {!canSave && <Alert className="mt-3" type="warning" showIcon title="配置或可用供应商已变化，请关闭后刷新并重新选择。"/>}
        </>}
      </Modal>
    </>}
  </>;
}
