import { Input, Select } from 'antd';
import { useState } from 'react';
import { modules, capabilities, sources } from '../../../src/integrations/data-providers/catalog';
import type { Observation, Snapshot } from './index';
import { Pill } from '../ui';

export const labels: Record<string,string> = {
  NORMAL:'正常', ABNORMAL:'异常', PAUSED:'暂停', HEALTHY:'健康', DEGRADED:'可用', UNHEALTHY_PARTIAL:'少量可用', UNHEALTHY_ZERO:'基本不可用', UNKNOWN:'暂无数据',
  ERROR:'检查失败', STALE:'已过期', success:'成功', failed:'调用失败', restricted:'内容受限或无效',
};
function status(value:string|null, empty:string, platform=false) {
  if (!value) return <span className="text-console-muted">{empty}</span>;
  const tone = ['HEALTHY','success','NORMAL'].includes(value) ? 'success' : ['failed','UNHEALTHY_ZERO','ERROR','ABNORMAL','PAUSED'].includes(value)
    ? 'danger' : ['UNHEALTHY_PARTIAL','DEGRADED','STALE'].includes(value) ? 'warning' : 'neutral';
  return <Pill tone={tone}>{platform && value==='DEGRADED' ? '服务降级' : labels[value] ?? '暂无数据'}</Pill>;
}
function time(at:number|null) {
  return at ? <div className="mt-1 text-xs text-console-muted">{new Date(at).toLocaleString('zh-CN',{hour12:false})}</div> : null;
}

function credentials(ids:string[]|null, id:string) {
  if (!ids) return '暂无报告';
  return ids.includes(id)?'已配置':'未配置';
}

export function Vendors({data}:{data:Snapshot}) {
  const [vendor,setVendor]=useState('');
  const [query,setQuery]=useState('');
  const keyword=query.trim().toLowerCase();
  const matching=data.operations.filter(item=>(!vendor||vendor===item.provider) &&
    [item.label,item.method,item.path,sources[item.source],modules[item.module],capabilities[item.capability]]
      .some(field=>field.toLowerCase().includes(keyword)));
  return <>
    <div className="flex flex-wrap items-center gap-2">
      <Select aria-label="查看供应商" style={{width:140}} value={vendor} onChange={setVendor}
        options={options('全部供应商',data.providers)}/>
      <Input aria-label="搜索接口" className="max-w-xs" value={query} onChange={event=>setQuery(event.target.value)}
        placeholder="搜索来源、用途或接口路径" allowClear/>
      <p className="text-xs text-console-muted">凭据由 Worker 环境提供。技术状态按接口共享，官方状态每分钟刷新。</p>
    </div>
    {!matching.length && <p className="p-4 text-center text-console-muted">没有匹配的接口</p>}
    {Object.entries(data.providers).map(([id,name])=>{
      const platform=data.platformHealth?.[id];
      const endpoints=new Map<string,Observation[]>();
      for(const item of matching.filter(row=>row.provider===id)) {
        const key=item.method+' '+item.path;
        const group=endpoints.get(key)??[];
        group.push(item);
        endpoints.set(key,group);
      }
      if (!endpoints.size) return null;
      return <section key={id} className="surface">
        <header className="surface-heading">
          <div><h2>{name} · {endpoints.size} 个接口</h2>
            <p className="mt-1 text-xs text-console-muted">解析 Worker 凭据 · {credentials(data.configured,id)}
              {' · 采集 Worker 凭据 · '}{credentials(data.collectionConfigured,id)}</p></div>
          {platform && <div className="text-xs">官方平台状态 {status(platform.level,'暂无报告',true)}{time(platform.checked)}</div>}
        </header>
        {id==='dataxapi' && <p className="border-b border-console-line p-4 text-xs text-console-muted">
          采集支持抖音、小红书和 B 站搜索。B 站取流仅在自动切换时用于已确认的单 P。资产导入支持微信视频号逐字稿，B 站仅支持单 P。
          <a className="text-console-accent" href="https://dataxapi.com/zh/status/" target="_blank" rel="noreferrer">查看官方状态</a>
        </p>}
        {[...endpoints].map(([key,group])=>{
          const item=group[0]!;
          return <div key={key} className="grid items-center gap-2 border-b border-console-line p-4 last:border-none md:grid-cols-[minmax(0,1fr)_16rem_9rem]">
            <div><strong>{sources[item.source]} · {item.label}</strong>
              <div className="mt-1 font-mono text-xs break-all text-console-muted">{key}</div>
            </div>
            <div className="text-xs text-console-muted">{group.map(op=><p key={op.module}>{modules[op.module]} · {capabilities[op.capability]}</p>)}</div>
            <div className="text-xs">技术状态 {item.health==='UNKNOWN'?'未知':status(item.health,'未知')}
              {item.level && <div className="mt-1">官方 {status(item.level,'暂无报告')}{time(item.checked)}</div>}
            </div>
          </div>;
        })}
      </section>;
    })}
  </>;
}

const options=(all:string,values:Record<string,string>)=>[{value:'',label:all},
  ...Object.entries(values).map(([value,label])=>({value,label}))];
const ratio=(success:number,calls:number)=>calls?(success*100/calls).toFixed(1)+'%':'—';
export function Monitoring({data}:{data:Snapshot}) {
  const [module,setModule]=useState('');
  const [source,setSource]=useState('');
  const [provider,setProvider]=useState('');
  const rows=data.operations.filter(row=>(!module||module===row.module)&&(!source||source===row.source)&&
    (!provider||provider===row.provider)).sort((a,b)=>(b.called??0)-(a.called??0));
  const calls=rows.reduce((n,row)=>n+(row.today?.calls??0),0);
  const success=rows.reduce((n,row)=>n+(row.today?.success??0),0);
  const available=rows.every(row=>row.today);
  return <section className="surface">
    <header className="surface-heading">
      <div><h2>今日调用 · {data.date}（北京时间）</h2>
        <p className="mt-1 text-xs text-console-muted">按模块和接口统计。包含补查、备用和取流请求，排除官方健康检查。最近调用保留 24 小时。取链成功表示拿到候选地址。</p>
      </div>
      <strong>{!rows.length?'没有匹配的接口':available?calls+' 次 · 成功率 '+ratio(success,calls):'统计暂不可用'}</strong>
    </header>
    <div className="flex flex-wrap gap-2 border-b border-console-line p-4">
      <Select aria-label="业务模块" style={{width:130}} value={module} onChange={setModule} options={options('全部模块',modules)}/>
      <Select aria-label="内容来源" style={{width:130}} value={source} onChange={setSource} options={options('全部来源',sources)}/>
      <Select aria-label="供应商" style={{width:140}} value={provider} onChange={setProvider} options={options('全部供应商',data.providers)}/>
    </div>
    {rows.map(row=>{
      const m=row.today;
      return <div key={row.module+row.path} className="grid items-center gap-3 border-b border-console-line p-4 last:border-none lg:grid-cols-[minmax(0,1fr)_16rem_10rem]">
        <div>
          <strong>{modules[row.module]} · {sources[row.source]} · {row.label}</strong>
          <div className="mt-1 text-xs break-all text-console-muted">{data.providers[row.provider]} · <code>{row.method} {row.path}</code></div>
        </div>
        <div className="text-xs">
          {m?<><p>{m.calls} 次 · 成功率 {ratio(m.success,m.calls)} · 平均 {m.averageMs===null?'—':m.averageMs+' ms'}</p>
            <p className="mt-1 text-console-muted">成功 {m.success} 失败 {m.failed} 受限 {m.restricted}</p></>:'统计暂不可用'}
        </div>
        <div className="text-xs">最近 {status(row.outcome,'暂无调用')}{time(row.called)}</div>
      </div>;
    })}
  </section>;
}
