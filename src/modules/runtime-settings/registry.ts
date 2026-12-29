import { platforms } from '../collection-config/plan.js';
import { validProviders } from '../collection-config/providers.js';
import type {AppConfig} from '../../config/config.js';
import {DomainError} from '../identity/store.js';
import { defaultTaskConcurrency, queues, DEFAULT_ASSET_GRAPH_CONCURRENCY, MAX_ASSET_GRAPH_CONCURRENCY,
 DEFAULT_VOICEPRINT_DISPATCH_CONCURRENCY, MAX_VOICEPRINT_DISPATCH_CONCURRENCY,
 DEFAULT_SCHEDULER_INTERVAL_MS, MIN_SCHEDULER_INTERVAL_MS, MAX_SCHEDULER_INTERVAL_MS } from '../tasks/task-policy.js';
import {defaultImageInterpretationPrompt,imageInterpretationPromptKey} from '../image-interpretations/prompt.js';
import {MAX_INDEX_OPERATION_TIMEOUT_MS} from '../../lib/search-index/operation.js';
import { sourceIds, sources, providerKey, candidates } from '../../integrations/link-resolution/catalog.js';
import { isReviewVersionList, reviewKey, reviewPlatforms } from './app-review.js';
export type Category='app-review'|'link-providers'|'asr'|'rag'|'tasks'|'storage'|'billing'|'features'|'deployment';
export const DRAIN_TIMEOUT_KEY='deployment.drainTimeoutMs';
export const DEFAULT_DRAIN_TIMEOUT_MS=600000;
export const MAX_DRAIN_TIMEOUT_MS=3600000;
export const SCHEDULER_INTERVAL_KEY='tasks.schedulerIntervalMs';
export const GRAPH_CONCURRENCY_KEY='tasks.concurrency.assetGraph';
export const VOICEPRINT_CONCURRENCY_KEY='tasks.concurrency.voiceprint';
export interface CapacitySetting {
 scope:string;
 unit:string;
 environmentKey?:string;
 environmentDefault?:number;
}
export interface SettingDefinition {key:string;category:Category;label:string;description:string;type:'number'|'boolean'|'select'|'string'|'text'|'version-list';default:unknown;min?:number;max?:number;options?:string[];effect:string;capacity?:CapacitySetting;}
export const settings:SettingDefinition[]=[
 ...reviewPlatforms.map((platform): SettingDefinition => ({
  key:reviewKey(platform), category:'app-review', type:'version-list', default:[],
  label:(platform === 'ios' ? 'iOS' : 'Android') + ' 审核中的版本',
  description:'送审时输入安装包版本号并按回车，例如 1.0.1。审核通过后移除对应版本。',
  effect:'保存后，下次 App 冷启动时生效',
 })),
 ...sourceIds.map((source): SettingDefinition=>({
  key:providerKey(source),category:'link-providers',type:'select',default:'justone',options:candidates(source),
  label:sources[source],description:'链接解析供应商',effect:'下一次任务执行',
 })),
 {key:'asr.computePolicy',category:'asr',label:'新任务调度策略',description:'优先申请 ACS GPU，缺货时可使用已配置的 CPU 算力。也可让新任务直接使用已有 ACK CPU 节点池。',type:'select',options:['gpu-first','ack-cpu'],default:'gpu-first',effect:'只影响新建转写任务，已排队和在途任务沿用原策略'},
 {key:imageInterpretationPromptKey,category:'features',label:'图片解读提示词',description:'单张图片解读时发送给模型的提示词。',type:'text',min:1,max:10000,default:defaultImageInterpretationPrompt,effect:'保存后对后续请求生效'},
 {key:DRAIN_TIMEOUT_KEY,category:'deployment',label:'服务排空上限（毫秒）',description:'旧服务最多等待10–60分钟；工作完成后立即退出，达到上限强制结束。首次排空信号固定本次预算，重复停止信号不延长。',type:'number',min:DEFAULT_DRAIN_TIMEOUT_MS,max:MAX_DRAIN_TIMEOUT_MS,default:DEFAULT_DRAIN_TIMEOUT_MS,effect:'用于后续排空；发布期间请勿调整，不改变已开始的排空预算'},
 {key:'rag.denseCandidates',category:'rag',label:'向量召回候选数',description:'资产混合检索中向量分支的候选数量。',type:'number',min:1,max:200,default:20,effect:'后续查询，执行中查询保持原参数'},
 {key:'rag.bm25Candidates',category:'rag',label:'关键词召回候选数',description:'BM25 关键词分支的候选数量；最终返回数量仍由请求 topK 决定。',type:'number',min:1,max:200,default:20,effect:'后续查询'},
 {key:'rag.hybridCandidates',category:'rag',label:'混合检索候选数',description:'融合后送入权限复核与可选重排的候选预算。',type:'number',min:1,max:200,default:30,effect:'后续查询'},
 {key:'rag.rrfK',category:'rag',label:'RRF 融合平滑参数',description:'控制多路排序融合对名次差异的敏感程度；不是返回条数。',type:'number',min:1,max:10000,default:60,effect:'后续混合查询'},
 {key:'rag.searchConcurrency',category:'rag',label:'Milvus 检索并发',description:'每个 API 进程同时发出的 Milvus 操作上限；检索还受请求准入和回源额度约束。',type:'number',min:1,max:50,default:50,effect:'新查询使用当前上限，执行中的操作继续完成',capacity:{scope:'每个 API 进程',unit:'次操作'}},
 {key:'rag.milvusWorkerConcurrency',category:'rag',label:'Milvus 后台并发',description:'每个 Worker 进程的 Milvus 操作上限，包含写入、维护和恢复读。',type:'number',min:1,max:50,default:8,effect:'Worker 同步配置后限制新操作',capacity:{scope:'每个 Worker 进程',unit:'次操作'}},
 {key:'rag.embeddingBatchSize',category:'rag',label:'Embedding 索引批次',description:'资产索引单次百炼请求最多20条，构建快照会将较大配置限制为20。资料关键词模式不调用 Embedding。',type:'number',min:1,max:256,default:20,effect:'新索引构建快照'},
 {key:'rag.indexConcurrency',category:'rag',label:'索引批次并发',description:'单次索引构建中的批次并发，受 Worker 入库队列和 Milvus 操作额度约束。',type:'number',min:1,max:16,default:2,effect:'新索引构建快照',capacity:{scope:'单次索引构建',unit:'个批次'}},
 {key:'rag.embeddingTimeoutMs',category:'rag',label:'Embedding 超时（毫秒）',description:'索引构建和查询向量请求的执行时限。',type:'number',min:1000,max:MAX_INDEX_OPERATION_TIMEOUT_MS,default:30000,effect:'新索引构建快照及后续查询'},
 {key:'rag.embeddingMaxRetries',category:'rag',label:'Embedding 索引重试次数',description:'单批索引的额外尝试上限；查询保持现有不自动重试约定。',type:'number',min:0,max:5,default:2,effect:'新索引构建快照'},
 {key:'rag.rerankTimeoutMs',category:'rag',label:'重排请求超时（毫秒）',description:'已配置重排服务时使用的 HTTP 执行时限。',type:'number',min:1000,max:600000,default:30000,effect:'后续查询'},
 {key:'rag.contentAssetRerankBudgetMs',category:'rag',label:'资产重排等待预算（毫秒）',description:'超出预算沿用已授权召回顺序，不把等待预算当作服务调用超时。',type:'number',min:1,max:30000,default:200,effect:'后续资产查询'},
 {key:'rag.plainTextMaxChars',category:'rag',label:'手动正文字符上限',description:'手动文本和常规资产正文索引的字符数上限，导入文档按资产正文技术上限入库。',type:'number',min:1,max:5000000,default:50000,effect:'新执行批次'},
 {key:'tasks.maxAttempts',category:'tasks',label:'自动执行次数上限',description:'包含首次执行；只应用到新建任务。',type:'number',min:1,max:9,default:3,effect:'新建任务'},
 {key:'tasks.retryBaseMs',category:'tasks',label:'重试基础间隔（毫秒）',description:'指数退避并保留抖动，未知外部结果不自动重提交。',type:'number',min:100,max:60000,default:1000,effect:'新执行批次'},
 {key:'tasks.retryMaxMs',category:'tasks',label:'重试最大间隔（毫秒）',description:'必须不小于基础间隔。',type:'number',min:100,max:3600000,default:60000,effect:'新执行批次'},
 ...queues.map(q=>({key:`tasks.concurrency.${q}`,category:'tasks' as const,label:`${({indexing:'知识库入库',transcription:'语音转写',extraction:'文档解析',generation:'AI 生成',maintenance:'系统维护'})[q]}队列并发`,
  description:({indexing:'切片、Embedding 和 Milvus 写入。',transcription:'音频准备、转写提交与收尾；受实际计算节点容量限制。',extraction:'文档和链接提取；解析节点另有共享容量。',generation:'聊天、定位、大纲等生成任务；受模型服务限流约束。',maintenance:'存储清理、节点启动等维护任务。'})[q],
  type:'number' as const,min:1,max:32,default:defaultTaskConcurrency[q],effect:'Worker 约 5 秒同步，执行中任务继续完成',capacity:{scope:'每个 Worker 进程',unit:'个任务'}})),
 {key:SCHEDULER_INTERVAL_KEY,category:'tasks',label:'Scheduler 扫描间隔',description:'上一轮派发和恢复结束后等待的时间；间隔越短，空闲扫描频率越高。',type:'number',min:MIN_SCHEDULER_INTERVAL_MS,max:MAX_SCHEDULER_INTERVAL_MS,default:null,effect:'每轮使用验证后的配置，下一轮等待按新间隔执行',capacity:{scope:'每个 Scheduler 进程',unit:'毫秒',environmentKey:'SCHEDULER_INTERVAL_MS',environmentDefault:DEFAULT_SCHEDULER_INTERVAL_MS}},
 {key:GRAPH_CONCURRENCY_KEY,category:'tasks',label:'资产图谱建图并发',description:'Redis 中共享的建图任务总额度，包含所有生成 Worker。每个账号仍由独立租约串行处理，数据库和向量索引有各自的保护额度。',type:'number',min:1,max:MAX_ASSET_GRAPH_CONCURRENCY,default:null,effect:'图谱 Worker 约 10 秒协调本进程和全局额度，执行中任务继续完成',capacity:{scope:'全环境共享',unit:'个任务',environmentKey:'ASSET_GRAPH_CONCURRENCY',environmentDefault:DEFAULT_ASSET_GRAPH_CONCURRENCY}},
 {key:VOICEPRINT_CONCURRENCY_KEY,category:'tasks',label:'声纹派发并发上限',description:'所有声纹登记和匹配任务的共享上限；实际可用额度仍随推理服务忙碌反馈自适应调整。',type:'number',min:1,max:MAX_VOICEPRINT_DISPATCH_CONCURRENCY,default:null,effect:'Worker 约 5 秒同步，后续领取使用新上限，执行中任务继续完成',capacity:{scope:'全环境共享',unit:'个任务',environmentKey:'VOICEPRINT_DISPATCH_CONCURRENCY',environmentDefault:DEFAULT_VOICEPRINT_DISPATCH_CONCURRENCY}},
 {key:'storage.maxUploadBytes',category:'storage',label:'业务上传上限（字节）',description:'同时受部署HTTP硬上限限制。',type:'number',min:1,max:2147483648,default:104857600,effect:'新上传申请'},
 {key:'storage.quotaBytes',category:'storage',label:'用户存储额度（字节）',description:'当前统一额度；不自动删除已有对象。',type:'number',min:1,max:Number.MAX_SAFE_INTEGER,default:1073741824,effect:'后续容量检查'},
 {key:'billing.policyVersion',category:'billing',label:'计费策略版本',description:'选择已有不可变策略；历史账户和账本不重写。',type:'string',default:'credit-policy-v1',effect:'后续新发放/预留，沿用现有计费规则'},
 {key:'features.documentIngestion',category:'features',label:'文档入库',description:'控制资料受理，继续使用现有关键词流水线。',type:'boolean',default:true,effect:'后续请求'},
 {key:'features.contentAssetIndexing',category:'features',label:'资产正文索引',description:'控制后续正文修改是否创建索引任务，不删除已有索引或取消执行中任务。',type:'boolean',default:false,effect:'后续正文变更请求'},
];
export type Values=Record<string,unknown>;
export const defaults=():Values=>Object.fromEntries(settings.map(d=>[d.key,structuredClone(d.default)]));
export function rejectSecrets(value:unknown):void{
 if(!value||typeof value!=='object')return;
 for(const[key,child]of Object.entries(value)){
  const name=key.toLowerCase().replace(/[_-]/g,'');
  if(/(?:password|secret|apikey|accesskeyid|accesskeysecret|securitytoken|authorization|credentials?|accesstoken|privatekey)$/.test(name))throw new DomainError(400,'CONFIGURATION_SECRET_FORBIDDEN');
  if(typeof child==='string'&&/^https?:\/\//.test(child)){
   try{const url=new URL(child);if(url.username||url.password||[...url.searchParams.keys()].some(k=>/token|signature|secret|accesskey/i.test(k)))throw new DomainError(400,'CONFIGURATION_SECRET_FORBIDDEN');}catch(e){if(e instanceof DomainError)throw e;}
  }
  rejectSecrets(child);
 }
}
export function validateValues(values:Values,base:AppConfig):Values{
 if(!values||typeof values!=='object'||Array.isArray(values))throw new DomainError(400,'CONFIGURATION_INVALID');
 rejectSecrets(values);
 const all=defaults();
 for(const[key,value]of Object.entries(values)){
  // Existing snapshots may retain this key. Admin writes are limited to registered fields.
  if(key==='features.tagProvider')continue;
  // During the provider cutover preserve only the exact routes understood by
  // the next release. The legacy settings API still cannot author these keys.
  const platform=platforms.find(id=>key==='collectionProvider.'+id);
  if(platform || key==='externalLinkProvider.xiaohongshu' || key==='externalLinkProvider.douyin'){
   if(platform ? !validProviders(platform,value) : value!=='justone' && value!=='tikhub')throw new DomainError(400,'CONFIGURATION_INVALID');
   all[key]=structuredClone(value);
   continue;
  }
  const d=settings.find(d=>d.key===key);if(!d)throw new DomainError(400,'CONFIGURATION_KEY_UNKNOWN');
  if(d.type==='number'&&!(d.default===null&&value===null)&&(!Number.isSafeInteger(value)||Number(value)<d.min!||Number(value)>d.max!)
   ||d.type==='boolean'&&typeof value!=='boolean'||d.type==='select'&&!d.options!.includes(value as string)
   ||d.type==='version-list'&&!isReviewVersionList(value)
   ||d.type==='string'&&(typeof value!=='string'||!/^[A-Za-z0-9._-]{1,64}$/.test(value))
   ||d.type==='text'&&(typeof value!=='string'||value.trim().length<d.min!||value.length>d.max!||value.includes('\u0000')||/\p{Surrogate}/u.test(value)))throw new DomainError(400,'CONFIGURATION_INVALID');
  all[key]=structuredClone(value);
 }
 if(Number(all['tasks.retryBaseMs'])>Number(all['tasks.retryMaxMs'])||Number(all['storage.maxUploadBytes'])>base.uploadHardMaxBytes)throw new DomainError(400,'CONFIGURATION_INVALID');
 return all;
}
export function applyValues(base:AppConfig,values:Values,revision:number):AppConfig{
 const v=validateValues(values,base);
 return {...base,runtimeRevision:revision,
  schedulerIntervalMs:Number(v[SCHEDULER_INTERVAL_KEY]??base.schedulerIntervalMs),
  assetGraphConcurrency:Number(v[GRAPH_CONCURRENCY_KEY]??base.assetGraphConcurrency),
  voiceprint:base.voiceprint?{...base.voiceprint,dispatchConcurrency:Number(v[VOICEPRINT_CONCURRENCY_KEY]??base.voiceprint.dispatchConcurrency)}:undefined,
  linkProviders:Object.fromEntries(sourceIds.map(source=>[source,v[providerKey(source)]])) as AppConfig['linkProviders'],maxUploadBytes:Number(v['storage.maxUploadBytes']),storageQuotaBytes:Number(v['storage.quotaBytes']),
  asrComputePolicy:v['asr.computePolicy'] as AppConfig['asrComputePolicy'],
  imageInterpretationPrompt:v[imageInterpretationPromptKey] as string,
  billingPolicyVersion:v['billing.policyVersion'] as string,
  rag:{...base.rag,enabled:v['features.documentIngestion'] as boolean,
   plainTextMaxChars:Number(v['rag.plainTextMaxChars']),embeddingBatchSize:Number(v['rag.embeddingBatchSize']),indexingConcurrency:Number(v['rag.indexConcurrency']),
   embeddingTimeoutMs:Number(v['rag.embeddingTimeoutMs']),embeddingMaxRetries:Number(v['rag.embeddingMaxRetries']),rerankTimeoutMs:Number(v['rag.rerankTimeoutMs']),contentAssetRerankBudgetMs:Number(v['rag.contentAssetRerankBudgetMs'])},
  milvus:{...base.milvus,searchConcurrency:Number(v['rag.searchConcurrency']),workerConcurrency:Number(v['rag.milvusWorkerConcurrency']),denseCandidates:Number(v['rag.denseCandidates']),bm25Candidates:Number(v['rag.bm25Candidates']),hybridCandidates:Number(v['rag.hybridCandidates']),rrfK:Number(v['rag.rrfK'])},
  kb:{...base.kb,contentAssetEnabled:v['features.contentAssetIndexing'] as boolean},
  taskPolicy:{maxAttempts:Number(v['tasks.maxAttempts']),retryBaseMs:Number(v['tasks.retryBaseMs']),retryMaxMs:Number(v['tasks.retryMaxMs']),
   concurrency:Object.fromEntries(queues.map(q=>[q,Number(v[`tasks.concurrency.${q}`])])) as AppConfig['taskPolicy']['concurrency']}};
}
