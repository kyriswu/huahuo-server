import {Alert,Button,Input,Skeleton} from 'antd';
import { TabStrip } from './navigation';
import { CopyValue } from './ui';
import {useEffect,useRef,useState} from 'react';
import {AdminApiError,adminRequest,type AdminIdentity} from './session';
interface TrialStatus {id:string;state:'running'|'completed'|'failed'|'cancelled';phase:string;fileName?:string;configRevision:number;configHash?:string;nodeId?:string;metrics:Record<string,number>;error?:string;}
interface Capabilities {parserEnabled:boolean;unavailableReason:'no_online_node'|null;retentionSeconds:number;onlineNodes:{id:string;name:string}[];configRevision:number;}
interface TrialOutput {state:string;error?:string;result:Record<string,unknown>|null;}
const stateNames={running:'处理中',completed:'完成',failed:'失败',cancelled:'已取消'};
const phases:Record<string,string>={preparing:'准备请求',waiting_for_capacity:'等待 CPU 算力',parsing:'解析并收取结果',completed:'完成',failed:'失败',cancelled:'已取消'};
function message(cause:unknown){
 const code=cause instanceof AdminApiError?cause.code:typeof cause==='string'?cause:'';
 if(code==='ADMIN_TRIAL_BUSY')return '已有试用正在处理，请等待结束后再提交。';
 if(code==='ADMIN_TRIAL_PARSER_NOT_CONFIGURED'||/PROCESSING_NODE.*(?:DISABLED|UNAVAILABLE)/.test(code??''))return '文档解析调用尚未就绪，请先核对内网 API 调用开关和文档节点配置。';
 if(code==='ADMIN_TRIAL_SERVICE_UNREACHABLE')return '解析服务尚未就绪，本次尚未提交解析请求。请在处理节点中开机，等待 API 就绪后重试。';
 if(/UNKNOWN|UNCERTAIN/.test(code??''))return '远端结果尚未确认，系统没有自动重发。请先核实原任务。';
 if(/SOURCE_HOST|SOURCE_URL|SOURCE_URI/.test(code??''))return '文件链接不符合 OSS 地址规则，请检查完整链接和域名白名单。';
 if(cause instanceof AdminApiError&&cause.status===403)return '试用需要超级管理员权限，请重新确认当前账号。';
 if(/FILE.*(?:INVALID|MISMATCH|UNSUPPORTED)/.test(code??''))return '文件内容或格式不符合要求，请检查后重试。';
 return `试用未完成${code?'（'+code+'）':''}，请检查文件和解析服务。`;
}
export function DocumentTrial({open,admin,csrfToken,onSessionExpired,onOpenConfiguration}:{open:boolean;admin?:AdminIdentity;csrfToken?:string;onSessionExpired?:()=>void;onOpenConfiguration:()=>void}){
 const [cap,setCap]=useState<Capabilities>();const [loading,setLoading]=useState(true);const [url,setUrl]=useState('');
 const [id,setId]=useState<string>();
 const [job,setJob]=useState<TrialStatus>();const [output,setOutput]=useState<TrialOutput>();const [error,setError]=useState<string>();const [submitting,setSubmitting]=useState(false);const [cancelling,setCancelling]=useState(false);const [resultTab,setResultTab]=useState('markdown');const [refresh,setRefresh]=useState(0);const alive=useRef(true);
 const writable=admin?.role==='superadmin'&&Boolean(csrfToken);
 const fail=(cause:unknown)=>{if(cause instanceof AdminApiError&&cause.status===401)onSessionExpired?.();setError(message(cause));};
 useEffect(()=>{alive.current=true;return()=>{alive.current=false;};},[]);
 useEffect(()=>{if(!open)return;if(!writable){setLoading(false);return;}const controller=new AbortController();setLoading(true);adminRequest<Capabilities>('document-trials/capabilities',{signal:controller.signal}).then(data=>{if(!controller.signal.aborted){setCap(data);setLoading(false);}},cause=>{if(!controller.signal.aborted){fail(cause);setLoading(false);}});return()=>controller.abort();},[open,writable,refresh,onSessionExpired]);
 useEffect(()=>{
  if(!id||!writable||!open)return;const controller=new AbortController();let events:EventSource|undefined;let fetched=false;
  async function update(status:TrialStatus){if(controller.signal.aborted)return;setJob(status);
   if(status.state==='completed'&&!fetched){fetched=true;events?.close();const result=await adminRequest<TrialOutput>('document-trials/'+id+'/result',{signal:controller.signal});if(!controller.signal.aborted)setOutput(result);}
   else if(status.state==='failed'||status.state==='cancelled'){events?.close();if(status.error)setError(message(status.error));}
  }
  async function connect(){try{
   const status=await adminRequest<TrialStatus>('document-trials/'+id,{signal:controller.signal});await update(status);if(controller.signal.aborted||status.state!=='running')return;
   events=new EventSource('/admin/api/v1/document-trials/'+id+'/events');events.addEventListener('update',event=>{try{void update(JSON.parse((event as MessageEvent).data) as TrialStatus).catch(fail);}catch{setError('进度通知暂时无法读取，请刷新状态。');}});
   events.onerror=()=>{events?.close();if(!controller.signal.aborted)setError('试用连接已中断，请刷新状态。');};
  }catch(cause){if(controller.signal.aborted)return;if(cause instanceof AdminApiError&&cause.status===404){setId(undefined);setJob(undefined);setOutput(undefined);setError('本次试用已结束，请重新开始。');}else fail(cause);}}
  void connect();return()=>{controller.abort();events?.close();};
 },[id,writable,refresh,onSessionExpired,open]);
 const headers={'X-CSRF-Token':csrfToken??''};
 async function submit(){
  if(!cap?.parserEnabled||!writable||submitting||job?.state==='running')return;setError(undefined);if(!url.trim()){setError('请填写 OSS 文件链接。');return;}
  setSubmitting(true);setOutput(undefined);setJob(undefined);
  try{
   const next=await adminRequest<TrialStatus>('document-trials',{method:'POST',headers:{...headers,'Content-Type':'application/json'},body:JSON.stringify({fileUrl:url.trim()})});
   if(!alive.current)return;setJob(next);setId(next.id);
  }catch(cause){if(alive.current)fail(cause);}finally{if(alive.current)setSubmitting(false);}
 }
 async function cancel(){if(!id)return;setCancelling(true);try{setJob(await adminRequest<TrialStatus>('document-trials/'+id,{method:'DELETE',headers}));}catch(cause){fail(cause);}finally{setCancelling(false);}}
 const raw=output?.result;const first=raw&&Array.isArray(raw.results)?raw.results[0] as {content?:string}|undefined:undefined;
 const markdown=first?.content??'';
 function download(kind:'md'|'json'){const text=kind==='md'?markdown:JSON.stringify(raw,null,2);const link=document.createElement('a'),href=URL.createObjectURL(new Blob([text],{type:kind==='md'?'text/markdown;charset=utf-8':'application/json'}));link.href=href;link.download=(job?.fileName?.replace(/\.[^.]+$/,'')||'document')+'.'+kind;link.click();setTimeout(()=>URL.revokeObjectURL(href),1000);}
 const active=submitting||job?.state==='running';
 const jobPhase = job && (phases[job.phase] ?? job.phase);
  return (
    <div className="document-trial">
      <p className="configuration-help">
        使用已保存的配置运行解析。关闭弹窗后，当前任务会继续处理。刷新页面或服务重启后需重新开始。
      </p>
      {!writable && <Alert type="info" showIcon title="试用需要超级管理员权限。" />}
      {error && <Alert type="error" showIcon title={error}
        action={<Button size="small" onClick={() => setRefresh(current => current + 1)}>刷新状态</Button>} />}
      {loading ? (
        <div aria-busy="true" aria-label="正在加载文档解析配置"><Skeleton active paragraph={{ rows: 5 }} /></div>
      ) : writable && cap && (
        <section className="trial-section" aria-labelledby="trial-file-title">
          <header className="trial-heading">
            <h2 id="trial-file-title">选择文档</h2>
            <div className="trial-metadata">
              <span>配置版本 {cap.configRevision}</span>
              <span>候选节点 {cap.onlineNodes.length}</span>
            </div>
          </header>
          {!cap.parserEnabled && <Alert type="info" showIcon title="尚未配置文档解析节点"
            description={<>文件由外部服务解析。请在 <button type="button" onClick={onOpenConfiguration} className="cursor-pointer underline">处理节点</button> 中核对配置，并提前启动解析服务。</>} />}
          <form className="trial-submit" onSubmit={event => { event.preventDefault(); void submit(); }}>
            <div>
              <label htmlFor="trial-url" className="trial-label">OSS 文件链接</label>
              <Input id="trial-url" value={url} onChange={event => setUrl(event.target.value)} disabled={active}
                placeholder="粘贴完整 OSS 链接，保留签名参数" autoComplete="off" aria-describedby="trial-file-hint" />
            </div>
            <p className="configuration-help" id="trial-file-hint">
              支持 PDF、Word、Excel、PPT、TXT、Markdown、CSV。解析服务直接读取链接并限制文件大小。
              结果保留 {Math.round(cap.retentionSeconds / 60)} 分钟，服务重启后清除。图片按服务配置保存到 OSS，试用不会登记为业务素材。
            </p>
            <div className="trial-actions">
              <Button type="primary" htmlType="submit" loading={submitting} disabled={!cap.parserEnabled || job?.state === 'running'}>开始试用</Button>
              {job?.state === 'running' && <Button onClick={() => void cancel()} loading={cancelling}>取消本次试用</Button>}
            </div>
          </form>
        </section>
      )}
      {job && <section className="trial-section" aria-labelledby="trial-status-title" aria-live="polite">
        <header className="trial-heading">
          <h2 id="trial-status-title">解析状态</h2>
          <div className="trial-metadata">
            <span className="configuration-status" data-state={job.state}>{stateNames[job.state]}</span>
            {jobPhase !== stateNames[job.state] && <span>{jobPhase}</span>}
          </div>
        </header>
        <p className="configuration-help">{job.fileName ?? '正在准备请求'} · <CopyValue value={job.id} /></p>
        <dl className="trial-metrics">
          {([{ key: 'totalMs', label: '总耗时' }, { key: 'parseMs', label: '外部解析' }] as const).map(metric => {
            const milliseconds = job.metrics[metric.key];
            return <div key={metric.key}>
              <dt>{metric.label}</dt>
              <dd>{milliseconds === undefined ? '—' : `${(milliseconds / 1000).toFixed(3)} 秒`}</dd>
            </div>;
          })}
        </dl>
      </section>}
      {raw && <section className="trial-section trial-results" aria-labelledby="trial-result-title">
        <header className="trial-heading">
          <h2 id="trial-result-title">解析结果</h2>
          <div className="trial-actions">
            <Button onClick={() => download('md')}>下载 Markdown</Button>
            <Button onClick={() => download('json')}>下载 JSON</Button>
          </div>
        </header>
        <TabStrip sticky={false} label="解析结果" value={resultTab} onChange={setResultTab}
          items={[{ key: 'markdown', label: '完整 Markdown' }, { key: 'json', label: '完整 JSON' }]} />
        {resultTab === 'markdown'
          ? <Input.TextArea aria-label="完整 Markdown 结果" readOnly rows={16} value={markdown} className="font-mono text-xs" />
          : <Input.TextArea aria-label="完整 JSON 结果" readOnly rows={16} value={JSON.stringify(raw, null, 2)} className="font-mono text-xs" />}

      </section>}
    </div>
  );
}
