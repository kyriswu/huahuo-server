import { Alert, Button, Empty, Input, Modal, Segmented, Select, Skeleton } from 'antd';
import { useEffect, useRef, useState } from 'react';
import type { ProviderCallRates, ProviderCallReport } from '../../../src/contracts/provider-calls';
import { providerLabels } from '../../../src/modules/data-providers/collection';
import { AdminApiError, adminRequest, useAdminRead } from '../session';
import { Icon } from '../icons';
import './call-records.css';

type Props={editable:boolean;csrfToken:string;onSessionExpired:()=>void};
type Row=ProviderCallReport['items'][number];
type Rate=ProviderCallRates[number];
const base='link-providers/calls';
const vendors:Record<string,string>=providerLabels;
const priceLabels:Record<string,string>={published:'官方标价',observed:'历史扣费价',reference:'历史参考价',manual:'管理员定价',mixed:'多种来源'};
const basis=(key:string|null)=>key?priceLabels[key]:'未标注';
const platforms:Record<string,string>={douyin:'抖音',xiaohongshu:'小红书',bilibili:'B 站'};
const purposes:Record<string,string>={search:'关键词搜索',detail:'作品详情',media:'独立取流'};
const charges:Record<string,string>={estimated:'已估算',free:'不计费',unpriced:'待定价',unknown:'待核实'};
const outcomes:Record<string,string>={success:'成功',failed:'失败',restricted:'受限',pending:'未结案',cancelled:'已取消'};
const reasons:Record<string,string>={regular:'常规',retry:'重试',refresh:'地址补查',fallback:'备用调用'};
const filters=[
  ['platform','全部平台',platforms],['provider','全部供应商',vendors],['capability','全部用途',purposes],
  ['charge','全部计费状态',charges],['outcome','全部请求结果',outcomes],['reason','全部原因',reasons],
] as const;
const beijing=(date:Date)=>new Date(date.getTime()+8*3600_000).toISOString();
const day=(offset=0)=>beijing(new Date(Date.now()+offset*86400_000)).slice(0,10);
// Match PostgreSQL calendar-month subtraction, including month ends.
function firstRetainedDay(today:string) {
  const date=new Date(today);
  const start=Date.UTC(date.getUTCFullYear(),date.getUTCMonth()-6,1);
  const end=Date.UTC(date.getUTCFullYear(),date.getUTCMonth()-5,0);
  return new Date(Math.min(end,start+(date.getUTCDate()-1)*86400_000)).toISOString().slice(0,10);
}
const time=(stamp:string)=>beijing(new Date(stamp)).slice(0,19).replace('T',' ');
function range(key:string) {
  const today=day(),month=today.slice(0,7)+'-01';
  if(key==='昨天')return {from:day(-1),to:day(-1)};
  if(key==='本月')return {from:month,to:today};
  if(key==='上月'){
    const last=new Date(Date.parse(month)-86400_000).toISOString().slice(0,10);
    return {from:last.slice(0,7)+'-01',to:last};
  }
  return {from:key==='近 7 天'?day(-6):today,to:today};
}
function money(value:string|null,currency='CNY'){
  if(value===null)return '—';
  const [units,fraction='']=value.split('.');
  return (currency==='CNY'?'¥':'$')+units+'.'+fraction.replace(/0+$/u,'').padEnd(currency==='CNY'?2:3,'0');
}
function api(row:Pick<Row,'label'|'method'|'path'>) {
  return <><strong>{row.label}</strong><code>{row.method} {row.path}</code></>;
}
const csvCell=(value:unknown)=>{
  const raw=String(value??'');
  return '"'+(/^\s*[=+@-]/u.test(raw)?"'":'')+raw.replaceAll('"','""')+'"';
};
async function exportRows(path:string,signal:AbortSignal,filename:string) {
  const chunks:BlobPart[]=['\ufeff调用ID,时间（北京时间）,业务来源,平台,供应商,用途,接口名,请求方式,路径,主题,文章ID,页码,原因,HTTP状态,供应商代码,请求结果,耗时(ms),计费状态,原币,单价,价格依据,原币估算,折算汇率,折合人民币\r\n'];
  let cursor:string|null=null;
  do {
    const report:ProviderCallReport=await adminRequest(path+'&view=details&limit=500'+(cursor?'&before='+cursor:''),{signal});
    chunks.push(new Blob(report.items.map(item=>[item.id,time(item.startedAt),'内容采集',platforms[item.platform],vendors[item.provider],
      purposes[item.capability],item.label,item.method,item.path,item.topicName,item.articleId,item.page,reasons[item.reason],
      item.httpStatus,item.vendorCode,outcomes[item.outcome],item.elapsedMs,charges[item.charge],item.currency,item.unitPrice,basis(item.priceBasis),
      item.estimated,item.cnyRate,item.estimatedCny].map(csvCell).join(',')+'\r\n')));
    cursor=report.next;
  } while(cursor);
  signal.throwIfAborted();
  const anchor=document.createElement('a');
  anchor.href=URL.createObjectURL(new Blob(chunks,{type:'text/csv;charset=utf-8'}));
  anchor.download=filename;
  anchor.click();
  setTimeout(()=>URL.revokeObjectURL(anchor.href),5000);
}

function Rates({editable,csrfToken,onSessionExpired,close}:Props & {close:()=>void}) {
  const [version,update]=useState(0);
  const [change,setChange]=useState<Rate>();
  const [platform,setPlatform]=useState('');
  const [vendor,setVendor]=useState('');
  const [error,setError]=useState('');
  const [busy,setBusy]=useState(false);
  const {data,error:loadError}=useAdminRead<ProviderCallRates>(base+'/rates',version,onSessionExpired);
  const visible=data?.filter(rate=>(!platform||rate.platform===platform)&&(!vendor||rate.provider===vendor));
  async function save() {
    if(!change)return;
    const {path,revision,unitPrice}=change;
    if(!unitPrice || !/^(0|[1-9][0-9]{0,5})([.][0-9]{1,6})?$/u.test(unitPrice)){
      setError('请输入非负标准价，最多 6 位整数和 6 位小数。');return;
    }
    setBusy(true);
    try {
      await adminRequest(base+'/rates',{method:'PUT',headers:{'Content-Type':'application/json','X-CSRF-Token':csrfToken},
        body:JSON.stringify({path,revision,unitPrice})});
      setChange(undefined);setError('');update(n=>n+1);
    } catch(e){
      if(e instanceof AdminApiError && e.status===401)return onSessionExpired();
      if(e instanceof AdminApiError && e.status===409){
        setChange(undefined);update(n=>n+1);setError('价格已变更，请核对最新价格后再操作。');
      } else setError('价格未保存，请检查后重试。');
    } finally { setBusy(false); }
  }
  return <Modal open title="接口标准价" onCancel={()=>{if(!busy)close();}} footer={null} width={820}>
    <p className="call-help">按请求计价，搜索每页算一次。美元按 7 元折算，不计优惠。修改单价只影响后续费用估算，不改变 DataXAPI 的请求限价。</p>
    <div className="call-actions call-rate-filters">
      <Select aria-label="价格表平台" disabled={!!change} value={platform} onChange={setPlatform}
        options={[{value:'',label:'全部平台'},...Object.entries(platforms).map(([value,label])=>({value,label}))]}/>
      <Select aria-label="价格表供应商" disabled={!!change} value={vendor} onChange={setVendor}
        options={[{value:'',label:'全部供应商'},...Object.entries(vendors).map(([value,label])=>({value,label}))]}/>
      {visible && <small>共 {visible.length} 个接口</small>}
    </div>
    {visible?.some(rate=>rate.priceBasis==='reference') &&
      <p className="call-help">JustOneAPI 的 B 站搜索暂用历史参考价，近期零扣费记录无法确认标准价。</p>}
    {visible?.some(rate=>rate.comparisonOnly) &&
      <p className="call-help">DataXAPI 的 B 站作品详情缺少完整分 P 目录，该接口仅供比价。</p>}
    {(error||loadError) && <Alert type="error" title={error||loadError}/>}
    {!data && !loadError && <Skeleton active/>}
    <div className="call-rate-list">{visible?.map(row=><div className="call-rate" key={row.path}>
      <div><small>{platforms[row.platform]} · {vendors[row.provider]}{row.comparisonOnly?' · 仅比价':''}</small>{api(row)}</div>
      {change?.path===row.path?<div className="call-actions">
        <Input aria-label="标准单价" prefix={row.currency} style={{width:146}} inputMode="decimal" disabled={busy}
          value={change.unitPrice??''} onChange={e=>setChange({...change,unitPrice:e.target.value})}/>
        <Button loading={busy} onClick={()=>void save()} type="primary">保存</Button>
        <Button disabled={busy} onClick={()=>{setError('');setChange(undefined);}}>取消</Button>
      </div>:<div className="call-actions">
        <div className="call-rate-value">
          <strong>{row.unitPrice===null?'待定价':money(row.unitPrice,row.currency)}</strong>
          {row.currency==='USD' && row.unitPrice && <span> ≈ {money((Number(row.unitPrice)*7).toFixed(6))}</span>}
          <small>{basis(row.priceBasis)}</small>
        </div>
        {editable && !row.comparisonOnly && <Button type="link" disabled={!!change} onClick={()=>{setError('');setChange(row);}}>编辑</Button>}
      </div>}
    </div>)}</div>
  </Modal>;
}

export function CallRecords(props:Props) {
  const [dates,setDates]=useState(()=>range('今天'));
  const [period,setPeriod]=useState('今天');
  const [criteria,setCriteria]=useState<Record<string,string>>({});
  const [topic,setTopic]=useState('');
  const [details,setDetails]=useState(false);
  const [endpoint,setEndpoint]=useState('');
  const [history,setHistory]=useState<string[]>([]);
  const [revision,refresh]=useState(0);
  const [rates,setRates]=useState(false);
  const [row,inspect]=useState<Row>();
  const [busy,setBusy]=useState(false);
  const [issue,setIssue]=useState('');
  const exportController=useRef<AbortController|undefined>(undefined);
  useEffect(()=>()=>exportController.current?.abort(),[]);
  useEffect(()=>{
    const timer=setTimeout(()=>setCriteria(old=>old.topic===topic.trim()?old:{...old,topic:topic.trim()}),350);
    return ()=>clearTimeout(timer);
  },[topic]);
  const filtersQuery=new URLSearchParams({...dates,module:'collection'});
  for(const [name,value] of Object.entries(criteria))if(value)filtersQuery.set(name,value);
  const today=day(), earliest=firstRetainedDay(today);
  const valid=dates.from>=earliest && dates.to<=today && dates.from<=dates.to;
  const path=base+'?'+filtersQuery+(endpoint?'&path='+encodeURIComponent(endpoint):'');
  const before=history.at(-1);
  const itemsPath=path+'&view=details'+(before?'&before='+before:'');
  const summary=useAdminRead<ProviderCallReport>(valid?path:null,revision,props.onSessionExpired);
  const page=useAdminRead<ProviderCallReport>(valid&&details?itemsPath:null,revision,props.onSessionExpired);
  const report=summary.path===path?summary.data:undefined;
  const current=page.path===itemsPath?page.data:undefined;
  const totals=report?.totals;
  const error=!valid?'请在 '+earliest+' 至 '+today+' 内选择有效的起止日期。':summary.error||(details?page.error:'');
  function resetPage(){setHistory([]);setIssue('');}
  function preset(value:string){setPeriod(value);if(value!=='自定义')setDates(range(value));resetPage();}
  function drill(path:string){setEndpoint(path);setDetails(true);resetPage();}
  async function download(){
    const controller=new AbortController();exportController.current=controller;
    setBusy(true);setIssue('');
    try{await exportRows(path,controller.signal,'采集调用记录_'+dates.from+'_'+dates.to+'.csv');}
    catch(e){
      if(controller.signal.aborted)return;
      if(e instanceof AdminApiError&&e.status===401)props.onSessionExpired();
      else setIssue('导出失败，未下载不完整的数据。请重试。');
    }finally{setBusy(false);}
  }
  return <div className="call-records">
    <div className="call-line">
      <p className="call-help">业务来源 · 内容采集 · 按北京时间保留最近 6 个月，超期明细自动删除。</p>
      <div className="call-actions">
        <Button onClick={()=>setRates(true)}>接口标准价</Button>
        <Button icon={<Icon name="refresh" size={16}/>} onClick={()=>{preset(period);refresh(n=>n+1);}}>刷新</Button>
        <Button type="primary" disabled={!valid||!totals?.calls} loading={busy} onClick={()=>void download()}>导出明细</Button>
      </div>
    </div>
    <section className="surface call-controls">
      <div className="call-actions">
        <Select aria-label="时间范围" value={period} onChange={preset} options={['今天','昨天','近 7 天','本月','上月','自定义'].map(value=>({value}))}/>
        {(['from','to'] as const).map(key=><input key={key} type="date" aria-label={key==='from'?'开始日期':'结束日期'}
          value={dates[key]} min={earliest} max={today} onChange={e=>{setDates({...dates,[key]:e.target.value});setPeriod('自定义');resetPage();}}/>)}
        <Input allowClear aria-label="二级主题" placeholder="搜索二级主题" maxLength={80} value={topic}
          onChange={e=>{setTopic(e.target.value);resetPage();}}/>
        <Button type="link" onClick={()=>{setCriteria({});setTopic('');setEndpoint('');preset('今天');}}>重置</Button>
      </div>
      <div className="call-actions">
        {filters.map(([key,label,items])=><Select key={key} aria-label={label} value={criteria[key]||''}
          onChange={(v:string)=>{setCriteria({...criteria,[key]:v});if(['platform','provider','capability'].includes(key))setEndpoint('');resetPage();}}
          options={[{value:'',label},...Object.entries(items).map(([value,label])=>({value,label}))]}/>)}
      </div>
    </section>
    {endpoint && <div className="call-line"><code>{endpoint}</code><Button size="small" onClick={()=>drill('')}>清除接口筛选</Button></div>}
    {(issue||error)&&<Alert type="error" title={issue||error} showIcon/>}
    {valid && !error && !report && <Skeleton active/>}
    {valid && totals && <div className="call-stats" aria-live="polite">
      <section className="surface">已知费用估算<strong>{money(totals.calls?totals.estimatedCny:'0')}</strong><small>按调用时单价折算，未对账</small></section>
      <section className="surface">请求记录<strong>{totals.calls}</strong><small>{report?.groups?.length} 个接口</small></section>
      <section className="surface">预计计费<strong>{totals.billable}</strong><small>不计费 {totals.calls-totals.billable-totals.unknown} 次</small></section>
      <section className="surface">未计入估算<strong>{totals.unpriced+totals.unknown}</strong><small>待定价 {totals.unpriced} 次 · 待核实 {totals.unknown} 次</small></section>
    </div>}
    <section className="surface call-results">
      <header className="surface-heading call-line"><h2>{details?'逐笔记录':'按费用降序汇总'}</h2>
        <Segmented options={['接口汇总','逐笔记录']} value={details?'逐笔记录':'接口汇总'} onChange={value=>{
          setDetails(value==='逐笔记录');setEndpoint('');resetPage();
        }}/>
      </header>
      {!details && valid && report?.groups && (report.groups.length?<div className="call-scroll"><table>
        <thead><tr><th>平台 / 供应商</th><th>接口</th><th>记录数</th><th>计费数</th><th>单价</th><th>原币估算</th><th>人民币估算</th><th>操作</th></tr></thead>
        <tbody>{report.groups.map(item=><tr key={item.path+item.label}>
          <td>{platforms[item.platform]}<small>{vendors[item.provider]}</small></td><td>{api(item)}</td>
          <td>{item.calls}</td><td>{item.billable}</td>
          <td>{item.unitPrice===null?(item.multiplePrices?'多档':'待定价'):money(item.unitPrice,item.currency)}<small>{basis(item.priceBasis)}</small></td>
          <td>{money(item.estimated,item.currency)}</td><td><b>{money(item.estimatedCny)}</b>
            {!!(item.unknown+item.unpriced)&&<small>另有 {item.unknown+item.unpriced} 笔未计</small>}</td>
          <td><Button type="link" onClick={()=>drill(item.path)}>查看记录</Button></td></tr>)}</tbody>
      </table></div>:<Empty description="筛选范围内暂无采集调用"/>)}
      {details && valid && !current && !error && <Skeleton active/>}
      {details && valid && current && <>
        {current.items.length?<div className="call-scroll call-detail-table"><table>
          <thead><tr><th>时间 / 来源</th><th>平台 / 接口</th><th>主题 / 原因</th><th>请求结果</th><th>单价</th><th>计费状态</th><th>人民币估算</th><th>操作</th></tr></thead>
          <tbody>{current.items.map(item=><tr key={item.id}>
            <td>{time(item.startedAt)}<small>内容采集</small></td>
            <td>{platforms[item.platform]} · {vendors[item.provider]}<small>{api(item)}</small></td>
            <td>{item.topicName||'—'}<small>{reasons[item.reason]}</small></td>
            <td>{outcomes[item.outcome]}<small>{item.httpStatus?'HTTP '+item.httpStatus:'—'}</small></td>
            <td>{money(item.unitPrice,item.currency)}<small>{basis(item.priceBasis)}</small></td><td>{charges[item.charge]}</td>
            <td><b>{money(item.estimatedCny)}</b></td><td><Button type="link" onClick={()=>inspect(item)}>详情</Button></td>
          </tr>)}</tbody>
        </table></div>:<Empty description="暂无逐笔记录"/>}
        <div className="call-actions call-pages">
          <Button disabled={!before} onClick={()=>setHistory(history.slice(0,-1))}>上一页</Button>第 {history.length+1} 页
          <Button disabled={!current.next} onClick={()=>current.next&&setHistory([...history,current.next])}>下一页</Button>
        </div>
      </>}
    </section>
    <p className="call-help">仅统计接入后的采集 API 请求。搜索、补查、备用和重试分别记账。美元按 7 元折算，不含优惠和充值手续费。请求成功不代表已取得完整正文。</p>
    {rates && <Rates {...props} close={()=>setRates(false)}/>}
    {row && <Modal open title={'调用详情 #'+row.id} footer={null} onCancel={()=>inspect(undefined)}>
      <div className="call-detail">{api(row)}
        <p>{time(row.startedAt)} · 内容采集 · {platforms[row.platform]} · {vendors[row.provider]}</p>
        <p>{purposes[row.capability]} · {reasons[row.reason]} · 主题 {row.topicName||'—'} · {row.page?'第 '+row.page+' 页':'文章 ID '+(row.articleId||'—')}</p>
        <p>请求{outcomes[row.outcome]} · HTTP {row.httpStatus??'—'} · 业务码 {row.vendorCode??'—'} · 耗时 {row.elapsedMs===null?'—':row.elapsedMs+' ms'}</p>
        <p>单价 {money(row.unitPrice,row.currency)} · {basis(row.priceBasis)} · {charges[row.charge]}</p>
        <p>预估费用 {money(row.estimated,row.currency)} · 折合 {money(row.estimatedCny)}</p>
        <p className="call-help">实际扣费未对账。超时且未收到响应的请求保留为待核实。</p>
      </div>
    </Modal>}
  </div>;
}
