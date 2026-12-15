import {Alert, Button, Form, Input, InputNumber, Modal, Select, Skeleton, Switch, Table} from 'antd';
import {useCallback, useEffect, useState} from 'react';
import {imageInterpretationPromptKey} from '../../src/modules/image-interpretations/prompt.js';
import {AdminApiError, adminRequest, type AdminIdentity} from './session';
import {DocumentTrial} from './document-trial';
import {Icon} from './icons';
import {TabStrip} from './navigation';
import {CopyValue, SaveBar} from './ui';
import {ComputeStatusPanel} from './compute-status';
import './configuration.css';

type Category='document'|'rag'|'tasks'|'storage'|'billing'|'features'|'deployment';
type SettingsCategory=Exclude<Category,'document'>;
type Values=Record<string,unknown>;
interface Definition {key:string;category:SettingsCategory | 'asr';label:string;description:string;type:'number'|'boolean'|'select'|'string'|'text';min?:number;max?:number;options?:string[];effect:string;}
interface Configuration {revision:number;values:Values;updatedAt:string;definitions:Definition[];bootstrap:{cloudControlEnabled:boolean;documentAckEnabled:boolean;billingMode:string;uploadHardMaxBytes:number;environmentKeys:string[]};billingPolicies:{policy_version:string;mode:string;monthly_credit_limit:string;currency:string}[];}
interface DocumentApi {mode:'async';parameters:Record<string,unknown>|null;timeoutSeconds:number;pollMs:number;maxResponseBytes:number;}
const defaultDocumentApi=():DocumentApi=>({mode:'async',parameters:null,timeoutSeconds:3120,pollMs:2000,maxResponseBytes:67108864});
interface Node {id:string;name:string;capabilities:('document'|'audio')[];resourceClass:'cpu'|'gpu';mode:'ecs'|'always-on';regionId:string|null;instanceId:string|null;privateIp:string|null;baseUrl:string;healthPath:string;tokenEnv:string|null;concurrency:number;idleSeconds:number;startupSeconds:number;queueSeconds:number;revision:number;eciFallback?:Record<string,unknown>|null;documentApi?:DocumentApi;}
interface NodeStatus {state:'online'|'offline'|'starting'|'stopping'|'unknown';source:'ecs'|'eci'|'http';serviceReady:boolean|null;serviceStatus:'ready'|'unreachable'|'not_checked'|'not_running';canStart:boolean;checkedAt?:string;reason?:string;instanceStatus?:string;startup?:{taskId:string;state:string;error?:string}|null;}
const nodeStatusLabels = { online: '在线', offline: '不在线', starting: '开机中', stopping: '停机中', unknown: '状态未知' };
const nodeStatusDetail=(status?:NodeStatus)=>!status?'正在读取实例状态':status.state==='online'?`${status.source==='http'?'服务已运行':'实例已运行'} · ${status.serviceStatus==='ready'?'解析 API 可访问':status.serviceStatus==='not_checked'?'尚未确认解析 API 状态':'解析 API 暂不可达'}`:status.state==='starting'?'正在通过云端控制接口开机':status.state==='stopping'?'正在按空闲策略停机':status.state==='offline'?'实例或服务未运行':'无法确认实例状态，请检查查询权限和连接';
const labels:Record<Category,string>={document:'解析与模型',rag:'RAG 与检索',tasks:'后台任务',storage:'上传与容量',billing:'计费策略',features:'功能开关',deployment:'部署配置'};
const configurationTabs = [
  { key: 'nodes', label: '处理节点' },
  ...Object.entries(labels).map(([key, label]) => ({ key, label })),
];
const optionLabels:Record<string,string>={disabled:'关闭',async:'异步解析',sync:'同步解析'};
function NodeState({ status, checking = false }: { status?: NodeStatus; checking?: boolean }) {
  const state = status?.reason === 'STATUS_CHECKING' ? undefined : status?.state;
  const label = state ? nodeStatusLabels[state] : checking || status ? '检测中' : '待检测';
  return <span className="configuration-status" data-state={state}>{label}</span>;
}

function errorText(cause:unknown){
 if(cause instanceof AdminApiError){
  if(cause.code==='CONFIGURATION_CONFLICT')return '已有其他管理员更新此配置。请保留当前修改，刷新配置后重新核对并保存。';
  if(cause.code==='PROCESSING_NODE_IDENTITY_EXISTS')return '该 ECS 或服务地址已登记，请编辑已有节点。';
  if(cause.status===409)return '节点尚未排空。请等待已有任务结束；ECS 还需确认已节省停机后再修改。';
  if(cause.status===403)return '当前账号没有修改权限，或登录校验已失效。请重新登录后重试。';
  if(cause.status===400)return '配置未通过校验。请检查数值范围、完整 JSON、节点地址和密钥引用；不要填写密钥。';
  if(cause.status===503)return '配置依赖暂不可用。请检查节点连接和凭据引用后重试。';
 }
 return '暂时无法保存或读取配置。请重试。';
}

const serviceRows = [
 { service:'知识库检索', setting:'rag.searchConcurrency', unit:'次 Milvus 操作 / API 进程', dependency:'Milvus 检索和分词，PG 读取正文' },
 { service:'知识库入库', setting:'tasks.concurrency.indexing', unit:'个任务 / Worker', dependency:'切片、Embedding 和 Milvus 写入' },
 { service:'语音转写', setting:'tasks.concurrency.transcription', unit:'个任务 / Worker', dependency:'音频准备、转写节点和结果收尾' },
 { service:'文档解析', setting:'tasks.concurrency.extraction', unit:'个任务 / Worker', dependency:'解析节点、文件和链接提取' },
 { service:'AI 生成', setting:'tasks.concurrency.generation', unit:'个任务 / Worker', dependency:'聊天、定位、大纲及模型服务' },
 { service:'系统维护', setting:'tasks.concurrency.maintenance', unit:'个任务 / Worker', dependency:'存储清理、处理节点启动和定时作业' },
] as const;

function ServiceConcurrency({data,openRag,openNodes}:{data:Configuration;openRag:()=>void;openNodes:()=>void}) {
 const setting=(key:string)=>{
  const value=data.values[key];
  return typeof value==='number' ? value.toLocaleString('zh-CN') : '暂无配置';
 };
 return <section className="surface min-w-0" aria-label="服务并发">
  <div className="surface-heading configuration-heading">
   <h2>服务并发</h2>
   <span className="configuration-meta">配置版本 {data.revision}</span>
  </div>
  <div className="configuration-body">
   <Table rowKey="setting" pagination={false} size="small" scroll={{x:620}} dataSource={serviceRows}
    columns={[
     {title:'服务',dataIndex:'service'},
     {title:'已保存上限',render:(_,row)=><>{setting(row.setting)} {row.unit}</>},
     {title:'工作与依赖',dataIndex:'dependency'},
    ]} />
   <p className="configuration-help">
    Milvus 后台操作另有每个 Worker {setting('rag.milvusWorkerConcurrency')} 次的上限。
    转写和解析还受处理节点容量限制。实际执行数、排队数和等待时间在 Grafana 的 Worker 与 Scheduler 指标中查看。
   </p>
   <div className="flex flex-wrap gap-2">
    <Button onClick={openRag}>调整 Milvus 并发</Button>
    <Button onClick={openNodes}>查看处理节点</Button>
   </div>
  </div>
 </section>;
}

function SettingsEditor({data,category,editable,save}:{data:Configuration;category:SettingsCategory;editable:boolean;save:(values:Values)=>Promise<void>}){
 const [form]=Form.useForm();const [saving,setSaving]=useState(false);const [error,setError]=useState<string>();const [saved,setSaved]=useState(false);const [dirty,setDirty]=useState(false);
 const fields=data.definitions.filter(d=>d.category===category&&d.key!==imageInterpretationPromptKey);
 useEffect(()=>{form.setFieldsValue(Object.fromEntries(fields.map(d=>[d.key,data.values[d.key]])));setDirty(false);},[data,category,form]);
 function reset() {
  form.resetFields();
  form.setFieldsValue(Object.fromEntries(fields.map(field => [field.key, data.values[field.key]])));
  setDirty(false);
  setSaved(false);
  setError(undefined);
 }
 async function submit(values:Values){
  setSaving(true);setError(undefined);setSaved(false);
  try{const patch:Values={};for(const d of fields){const value=values[d.key];patch[d.key]=value;}await save(patch);setSaved(true);setDirty(false);}
  catch(cause){setError(errorText(cause));}finally{setSaving(false);}
 }
  return (
    <section className="surface min-w-0" aria-label={labels[category]}>
      <div className="surface-heading configuration-heading">
        <h2>{labels[category]}</h2>
        <span className="configuration-meta">配置版本 {data.revision}</span>
      </div>
      {error && <div className="configuration-body"><Alert type="error" showIcon title={error} /></div>}
      {saved && <div className="configuration-body"><Alert type="success" showIcon title="配置已保存" description="新任务按页面标注的生效方式使用此版本。" /></div>}
      <Form form={form} layout="vertical" requiredMark={false} onFinish={submit}
        disabled={!editable || saving} onValuesChange={() => { setDirty(true); setSaved(false); }}>
        {fields.length === 0 ? (
          <p className="configuration-body text-console-muted">当前没有可编辑的设置</p>
        ) : (
          <div className="configuration-settings">
            {fields.map(definition => (
              <Form.Item key={definition.key} name={definition.key} label={definition.label}
                valuePropName={definition.type === 'boolean' ? 'checked' : 'value'}
                extra={<span className="configuration-field-hint">{definition.description}<br />生效：{definition.effect}</span>}
                rules={definition.type === 'number' ? [{ required: true, message: '请填写有效数值。' }] : []}>
                {definition.type === 'boolean' ? <Switch checkedChildren="开启" unCheckedChildren="关闭" />
                  : definition.type === 'number' ? <InputNumber min={definition.min} max={definition.max} precision={0} className="w-full" />
                  : definition.key === 'billing.policyVersion' ? <Select options={data.billingPolicies.map(policy => ({
                    value: policy.policy_version, label: `${policy.policy_version} · ${policy.mode}`,
                  }))} />
                  : definition.type === 'select' ? <Select options={definition.options?.map(value => ({
                    value, label: optionLabels[value] ?? value,
                  }))} />
                  : definition.type === 'text' ? <Input.TextArea rows={6} maxLength={definition.max} showCount />
                  : <Input />}
              </Form.Item>
            ))}
          </div>
        )}
        {editable && fields.length > 0 && <SaveBar
          meta={<>上次保存 <time dateTime={data.updatedAt}>{new Date(data.updatedAt).toLocaleTimeString('zh-CN', {
            timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hour12: false,
          })}</time> · 配置版本 v{data.revision}</>}
          detail={dirty ? '有未保存的修改' : undefined}>
          <Button disabled={!dirty || saving} onClick={reset}>重置</Button>
          <Button type="primary" htmlType="submit" loading={saving} disabled={!dirty}>保存{labels[category]}</Button>
        </SaveBar>}
      </Form>
    </section>
  );
}

function NodeEditor({node,editable,cloudEnabled,refreshKey,onSave,onStart,onStatus}:{node:Node;editable:boolean;cloudEnabled:boolean;refreshKey:number;onSave:(node:Node,revision:number)=>Promise<void>;onStart:(id:string)=>Promise<{taskId:string;state:string}>;onStatus:(id:string,status:NodeStatus)=>void}){
 type Fields=Node&{eciFallbackJson:string;documentParametersJson:string};
 const [form]=Form.useForm<Fields>();const mode=Form.useWatch('mode',form)??node.mode;
 const resourceClass=Form.useWatch('resourceClass',form)??node.resourceClass,capabilities=node.capabilities;
 const [saving,setSaving]=useState(false);const [error,setError]=useState<string>();const [saved,setSaved]=useState(false);
 const [status,setStatus]=useState<NodeStatus>();const [statusAttempt,setStatusAttempt]=useState(0);const [starting,setStarting]=useState(false);
 useEffect(()=>{
  if(!node.name)return;
  setStatus(undefined);onStatus(node.id,{state:'unknown',source:node.mode==='ecs'?'ecs':'http',serviceReady:null,serviceStatus:'not_checked',canStart:false,reason:'STATUS_CHECKING'});
  const events=new EventSource(`/admin/api/v1/processing-nodes/${node.id}/events`);
  const update=(next:NodeStatus)=>{setStatus(next);onStatus(node.id,next);};
  events.addEventListener('update',event=>{try{update(JSON.parse((event as MessageEvent).data) as NodeStatus);}catch{setError('运行状态暂时无法读取，请刷新状态。');}});
  events.onerror=()=>update({state:'unknown',source:node.mode==='ecs'?'ecs':'http',serviceReady:null,serviceStatus:'not_checked',canStart:false,reason:'STATUS_CONNECTION_UNAVAILABLE'});
  const focused=()=>setStatusAttempt(n=>n+1);window.addEventListener('focus',focused);
  return()=>{events.close();window.removeEventListener('focus',focused);};
 },[node.id,node.name,node.mode,node.revision,refreshKey,statusAttempt,onStatus]);
 async function startNode(){setStarting(true);setError(undefined);try{const startup=await onStart(node.id);const next:NodeStatus={...status,state:'starting',source:status?.source??'ecs',serviceReady:false,serviceStatus:'not_running',canStart:false,startup};setStatus(next);onStatus(node.id,next);}catch(cause){setError(errorText(cause));}finally{setStarting(false);}}
 useEffect(()=>{form.resetFields();form.setFieldsValue({...node,documentApi:node.documentApi??defaultDocumentApi(),documentParametersJson:node.documentApi?.parameters?JSON.stringify(node.documentApi.parameters,null,2):'',eciFallbackJson:node.eciFallback?JSON.stringify(node.eciFallback,null,2):''});setError(undefined);},[node,form]);
 async function submit(values:Fields){
  setSaving(true);setError(undefined);setSaved(false);
  try{
   const {eciFallbackJson,documentParametersJson,documentApi,...fields}=values;
   const next:Node={...node,...fields,eciFallback:mode==='ecs'&&resourceClass==='gpu'&&capabilities.length===1&&capabilities[0]==='document'&&eciFallbackJson?.trim()?JSON.parse(eciFallbackJson):null,
    tokenEnv:values.tokenEnv?.trim()||null,regionId:mode==='ecs'?values.regionId:null,instanceId:mode==='ecs'?values.instanceId:null,privateIp:mode==='ecs'?new URL(values.baseUrl).hostname:null};
   if(capabilities.includes('document'))next.documentApi={...defaultDocumentApi(),...node.documentApi,...documentApi,mode:'async',parameters:documentParametersJson?.trim()?JSON.parse(documentParametersJson):null};
   else delete next.documentApi;
   await onSave(next,node.revision);setSaved(true);
  }catch(cause){setError(cause instanceof SyntaxError?'JSON 格式有误，请检查后重试。':errorText(cause));}finally{setSaving(false);}
 }
  return (
    <section className="surface min-w-0" aria-label="节点配置">
      <header className="surface-heading configuration-heading">
        <h2 className="wrap-anywhere">{node.name}</h2>
        <span className="configuration-mode" aria-label="运行方式">{node.mode === 'ecs' ? '按需启停' : '常驻运行'}</span>
      </header>
      {node.name && <div className="node-readout">
        <div className="node-readout-copy" role="status" aria-live="polite">
          <NodeState status={status} checking />
          <p>{nodeStatusDetail(status)}</p>
          {status?.checkedAt && <time dateTime={status.checkedAt}>
            最后检查 {new Date(status.checkedAt).toLocaleTimeString('zh-CN', { hour12: false })}
          </time>}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {node.mode === 'ecs' && <Button disabled={!editable || !cloudEnabled || !status?.canStart}
            loading={starting || status?.state === 'starting'} onClick={() => void startNode()}>
            {starting || status?.state === 'starting' ? '开机中' : '开机'}
          </Button>}
          <Button onClick={() => setStatusAttempt(current => current + 1)}>刷新状态</Button>
        </div>
      </div>}
      <div className="configuration-body">
        {node.mode === 'ecs' && !cloudEnabled && <Alert className="mb-5 wrap-anywhere" type="warning" showIcon
          title="当前部署未允许云端控制"
          description="请核对 RAM 凭据与 PROCESSING_NODES_CLOUD_CONTROL_ENABLED。解析 API 的内网可达性不影响云端开机权限。" />}
        {status?.startup?.state === 'failed' && status.state !== 'online' && <Alert className="mb-5" type="error" showIcon
          title="上次开机未完成" description="当前状态以云端实例检查为准，可刷新状态后重试。" />}
        {error && <Alert className="mb-5" type="error" showIcon title={error} />}
        {saved && <Alert className="mb-5" type="success" showIcon title="节点配置已保存" />}
        <Form className="node-form" form={form} layout="vertical" requiredMark={false} onFinish={submit}
          disabled={!editable || saving} onValuesChange={() => setSaved(false)}>
          <h3>连接与容量</h3>
          <p className="configuration-help">
            {node.mode === 'ecs' ? '云端开机不受内网限制，解析 API 需在同一 VPC 内访问。' : '直接调用已部署的 HTTP 服务，需要当前环境可达。'}
            解析参数默认沿用服务端配置。
          </p>
          <div className="node-fields">
            <Form.Item name="name" label="节点名称" rules={[{ required: true, whitespace: true, message: '请输入节点名称。' }]}>
              <Input maxLength={80} />
            </Form.Item>
            {mode === 'ecs' && <Form.Item name="instanceId" label="ECS 实例 ID" rules={[{ required: true, message: '请输入实例 ID。' }]}>
              <Input placeholder="i-…" />
            </Form.Item>}
            <Form.Item name="baseUrl" label="服务地址" rules={[{ required: true, message: '请输入完整 HTTP(S) 地址。' }, { type: 'url', message: '请输入完整 HTTP(S) 地址。' }]}>
              <Input placeholder="http://172.18.102.103:8000" />
            </Form.Item>
            <Form.Item name="concurrency" label="整机并发" rules={[{ required: true }]}>
              <InputNumber min={1} max={16} precision={0} className="w-full" />
            </Form.Item>
            <Form.Item name="idleSeconds" label={mode === 'ecs' ? '空闲停机等待（秒）' : '空闲等待（秒）'}
              extra={mode === 'ecs' ? '开机后或最后一个请求结束后计时，无排队及执行任务时自动停机。' : undefined} rules={[{ required: true }]}>
              <InputNumber min={1} max={3600} precision={0} className="w-full" />
            </Form.Item>
          </div>
          <details className="node-advanced">
            <summary>高级设置</summary>
            <div className="node-fields">
              <Form.Item name="resourceClass" label="计算资源">
                <Select options={[{ value: 'cpu', label: 'CPU' }, { value: 'gpu', label: 'GPU' }]} />
              </Form.Item>
              <Form.Item name="mode" label="唤醒方式">
                <Select options={[{ value: 'ecs', label: '启动既有 ECS' }, { value: 'always-on', label: '无需唤醒，直接调用' }]} />
              </Form.Item>
              {mode === 'ecs' && <Form.Item name="regionId" label="地域" rules={[{ required: true, message: '请输入地域。' }]}>
                <Input placeholder="cn-beijing" />
              </Form.Item>}
              <Form.Item name="healthPath" label="健康检查路径"><Input placeholder="/health" /></Form.Item>
              <Form.Item name="tokenEnv" label="鉴权变量名（可选）" extra="填写 PROCESSING_NODE_TOKEN_ 开头的部署变量名。">
                <Input placeholder="PROCESSING_NODE_TOKEN_DOCUMENT" autoComplete="off" />
              </Form.Item>
              {([
                { key: 'startupSeconds', label: '启动超时（秒）', min: 10, max: 3600 },
                { key: 'queueSeconds', label: '排队超时（秒）', min: 10, max: 86400 },
              ] as const).map(field => <Form.Item key={field.key} name={field.key} label={field.label} rules={[{ required: true }]}>
                <InputNumber min={field.min} max={field.max} precision={0} className="w-full" />
              </Form.Item>)}
              {capabilities.includes('document') && <Form.Item name={['documentApi', 'timeoutSeconds']} label="解析请求超时（秒）"
                extra="异步提交，完成后由服务回调通知。" rules={[{ required: true }]}>
                <InputNumber min={1} max={86520} precision={0} className="w-full" />
              </Form.Item>}
            </div>
            {capabilities.includes('document') && <Form.Item name="documentParametersJson" label="覆盖服务提取参数（可选）"
              extra="留空使用服务端默认配置。填写时提交完整 JSON，仅对本节点生效。">
              <Input.TextArea rows={6} spellCheck={false} className="font-mono text-xs" placeholder="通常留空，无需填写" />
            </Form.Item>}
            {mode === 'ecs' && resourceClass === 'gpu' && capabilities.length === 1 && capabilities[0] === 'document'
              && <Form.Item name="eciFallbackJson" label="A10 ECI 缺货回退（可选）"
                extra="留空关闭。仅在 ECS 明确缺货时按此配置新建 ECI，需提供镜像及网络信息。">
                <Input.TextArea rows={6} spellCheck={false} className="font-mono text-xs" />
              </Form.Item>}
            <p className="configuration-help">节点 <CopyValue value={node.id} /></p>
            <p className="configuration-help">已分配任务保留原节点和调用参数。修改机器地址、唤醒方式或并发前需先排空任务。</p>
          </details>
          <div className="configuration-footer node-footer">
            {editable && <Button type="primary" htmlType="submit" loading={saving}>保存节点配置</Button>}
            <span className="configuration-meta">节点版本 {node.revision}</span>
          </div>
        </Form>
      </div>
    </section>
  );
}

export function ConfigurationPage({admin,csrfToken,onSessionExpired}:{admin?:AdminIdentity;csrfToken?:string;onSessionExpired?:()=>void}){
 const [data,setData]=useState<Configuration>();const [nodes,setNodes]=useState<Node[]>([]);const [selected,setSelected]=useState<Node>();const [tab,setTab]=useState('nodes');const [trialOpen,setTrialOpen]=useState(false);const [loading,setLoading]=useState(true);const [error,setError]=useState<string>();const [attempt,setAttempt]=useState(0);
 const editable=admin?.role==='superadmin'&&Boolean(csrfToken);
 const [nodeStatuses,setNodeStatuses]=useState<Record<string,NodeStatus>>({});
 const nodeStatusChanged=useCallback((id:string,status:NodeStatus)=>setNodeStatuses(current=>({...current,[id]:status})),[]);
 function failed(cause:unknown){if(cause instanceof AdminApiError&&cause.status===401)onSessionExpired?.();setError(errorText(cause));}
 useEffect(()=>{const controller=new AbortController();setLoading(true);setError(undefined);Promise.all([adminRequest<Configuration>('configuration',{signal:controller.signal}),adminRequest<{items:Node[]}>('processing-nodes',{signal:controller.signal})]).then(([config,list])=>{if(!controller.signal.aborted){const documentNodes=list.items.filter(node=>node.capabilities.includes('document'));setData(config);setNodes(documentNodes);setSelected(documentNodes[0]);setLoading(false);}},cause=>{if(!controller.signal.aborted){failed(cause);setLoading(false);}});return()=>controller.abort();},[attempt,onSessionExpired]);
 const headers={'Content-Type':'application/json','X-CSRF-Token':csrfToken??''};
 async function saveSettings(category:SettingsCategory | 'asr',values:Values){try{const updated=await adminRequest<Pick<Configuration,'revision'|'values'|'updatedAt'>>(`configuration/${category}`,{method:'PUT',headers,body:JSON.stringify({revision:data!.revision,values})});setData(current=>current?{...current,...updated}:current);}catch(cause){if(cause instanceof AdminApiError&&cause.status===401)onSessionExpired?.();throw cause;}}
 async function startNode(id:string){try{return await adminRequest<{taskId:string;state:string}>(`processing-nodes/${id}/start`,{method:'POST',headers});}catch(cause){if(cause instanceof AdminApiError&&cause.status===401)onSessionExpired?.();throw cause;}}
 async function saveNode(node:Node,revision:number){try{const updated=await adminRequest<Node>(`processing-nodes/${node.id}`,{method:'PUT',headers,body:JSON.stringify({node,revision})});setNodes(current=>current.map(item=>item.id===updated.id?updated:item));setSelected(updated);}catch(cause){if(cause instanceof AdminApiError&&cause.status===401)onSessionExpired?.();throw cause;}}
  const tabs = data && [
    {
      key: 'nodes',
      label: '处理节点',
      children: (
        <div className="nodes-overview">
          <ComputeStatusPanel workload="asr" onSessionExpired={onSessionExpired}
            policy={{ current: data.values['asr.computePolicy'] === 'ack-cpu' ? 'ack-cpu' : 'gpu-first',
              editable, revision: data.revision, updatedAt: data.updatedAt, save: value => saveSettings('asr', { 'asr.computePolicy': value }) }} />
          {data.bootstrap.documentAckEnabled ? <ComputeStatusPanel workload="document-parser" onSessionExpired={onSessionExpired} /> : <div className="node-layout">
            <aside className="surface min-w-0" aria-label="文档解析节点列表">
              <div className="surface-heading configuration-heading">
                <h2 id="processing-nodes-title">文档解析节点</h2>
                <span className="configuration-meta">{nodes.length} 个</span>
              </div>
              {nodes.length > 0 && <div className="node-picker">
                <select aria-labelledby="processing-nodes-title" value={selected?.id ?? ''}
                  onChange={event => setSelected(nodes.find(node => node.id === event.target.value))}>
                  {nodes.map(node => <option value={node.id} key={node.id}>{node.name} · {node.resourceClass.toUpperCase()}</option>)}
                </select>
              </div>}
              {nodes.length > 0 && <ul className="node-list">
                {nodes.map(node => <li key={node.id}>
                  <button type="button" className="node-option" aria-pressed={selected?.id === node.id} onClick={() => setSelected(node)}>
                    <span className="node-option-name">{node.name}</span>
                    <span className="node-option-meta">
                      <span>{node.resourceClass.toUpperCase()}</span>
                      <NodeState status={nodeStatuses[node.id]} checking={selected?.id === node.id} />
                    </span>
                  </button>
                </li>)}
              </ul>}
              <p className="node-list-note">实例状态与解析 API 连通性分别检查。节点清单随代码发布维护。</p>
            </aside>
            {selected ? <NodeEditor key={selected.id} node={selected} editable={editable} cloudEnabled={data.bootstrap.cloudControlEnabled}
              refreshKey={attempt} onSave={saveNode} onStart={startNode} onStatus={nodeStatusChanged} />
              : <section className="surface configuration-body">
                <h2 className="font-semibold">尚未配置文档解析节点</h2>
                <p className="mt-2 text-console-muted">节点清单由代码发布维护。</p>
              </section>}
          </div>}
        </div>
      ),
    },
    ...Object.entries(labels).map(([key, label]) => ({
      key,
      label,
      children: key === 'document' ? (
        <section className="surface">
          <div className="surface-heading configuration-heading">
            <h2>{label}</h2>
          </div>
          <div className="configuration-body document-entry">
            <p>{data.bootstrap.documentAckEnabled ? '文档试用按需申请 CPU 算力，并使用 Docling 服务的默认解析参数。' : '使用处理节点上已保存的调用方式和提取参数试用解析服务。'}</p>
            <div className="flex flex-wrap gap-2">
              <Button type="primary" disabled={!editable} onClick={() => setTrialOpen(true)}>文档解析试用</Button>
              <Button onClick={() => setTab('nodes')}>管理处理节点</Button>
            </div>
          </div>
        </section>
      ) : (
        <div className="grid gap-5">
          {key === 'tasks' && <ServiceConcurrency data={data} openRag={() => setTab('rag')} openNodes={() => setTab('nodes')} />}
          <SettingsEditor key={key} data={data} category={key as SettingsCategory} editable={editable}
            save={values => saveSettings(key as SettingsCategory, values)} />
          {key === 'deployment' && <section className="surface">
            <div className="surface-heading configuration-heading"><h2>部署环境变量</h2></div>
            <div className="configuration-body">
              <p className="configuration-help">连接、凭据与部署总开关由部署环境提供。这里只显示变量名，更新后需重建对应进程。</p>
              <dl className="deployment-summary">
                <div><dt>部署计费模式</dt><dd>{data.bootstrap.billingMode}</dd></div>
                <div><dt>HTTP 上传硬上限</dt><dd>{data.bootstrap.uploadHardMaxBytes.toLocaleString()} 字节</dd></div>
              </dl>
              <ul className="deployment-keys">{data.bootstrap.environmentKeys.map(environmentKey => (
                <li key={environmentKey}><code>{environmentKey}</code></li>
              ))}</ul>
            </div>
          </section>}
        </div>
      ),
    })),
  ];

  return (
    <section className="configuration-page">
      <TabStrip items={configurationTabs} value={tab} label="运行配置" controls="configuration-panel"
        onChange={key => {
          setTab(key);
          window.scrollTo(0, 0);
        }} />
      <header className="page-heading">
        <div>
          <h1 className="page-title">运行配置</h1>
          <p className="page-description">管理处理节点与业务策略，保存时记录配置版本和修改审计。</p>
        </div>
        <Button className="icon-action" aria-label="刷新配置" icon={<Icon name="refresh" />} loading={loading} onClick={() => setAttempt(current => current + 1)}><span className="visually-hidden-mobile">刷新配置</span></Button>
      </header>
      {error && <Alert type="error" showIcon title={error}
        action={<Button size="small" onClick={() => setAttempt(current => current + 1)}>重试</Button>} />}
      {loading ? (
        <section className="surface configuration-body" aria-busy="true" aria-label="正在加载运行配置">
          <Skeleton active paragraph={{ rows: 8 }} />
        </section>
      ) : tabs && (
        <>
          {!editable && <Alert type="info" showIcon title="当前账号只能查看配置。修改配置需要超级管理员权限。" />}
          <div id="configuration-panel" role="tabpanel" aria-label={configurationTabs.find(item => item.key === tab)?.label} key={tab}>
            {tabs.find(item => item.key === tab)?.children}
          </div>
        </>
      )}
      <Modal className="document-modal" title="文档解析试用" open={trialOpen}
        onCancel={() => setTrialOpen(false)} footer={null} width={880}>
        <DocumentTrial open={trialOpen} admin={admin} csrfToken={csrfToken} onSessionExpired={onSessionExpired}
          onOpenConfiguration={() => { setTrialOpen(false); setTab('nodes'); }} />
      </Modal>
    </section>
  );
}
