import { deferParserAttempt } from '../../src/modules/ingestion/parser-task-continuation.js';
import { GraphProcessor } from '../../src/modules/asset-graph/processor.js';
import { graphGenerator } from '../../src/modules/asset-graph/matcher.js';
import { findGraphCandidates } from '../../src/modules/asset-graph/candidates.js';
import { graphVectorIndex } from '../../src/modules/asset-graph/vector-index.js';
import { graphVectorFixture } from '../support/graph-vector-fixture.js';
import { startGraphWorker } from '../../src/modules/asset-graph/worker.js';

import { createTestTaskEngine } from '../support/task-engine.js';
import { cleanDeletedChats } from '../../src/modules/chat/cleanup.js';
import {ChatJobs} from '../../src/modules/chat/jobs.js';
import {ChatAttachmentJobs} from '../../src/modules/chat/attachment-jobs.js';
import {ChatAttachments, cleanExpiredAttachmentDrafts, releaseThreadAttachments} from '../../src/modules/chat/attachments.js';
import {ChatAgentTurns} from '../../src/modules/chat/agent-turns.js';
import {AgentReplyJobs} from '../../src/modules/chat/agent-reply-jobs.js';
import {StorageJobs} from '../../src/modules/storage/jobs.js';
import {afterAll,beforeAll,describe,it,expect,vi} from 'vitest';
import {Readable} from 'node:stream';
import {createServer} from 'node:http';
import {randomUUID} from 'node:crypto';
import {mkdtemp,readFile,readdir,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Redis} from 'ioredis';
import {loadTestConfig as loadConfig} from '../sms-fixture.js';
import {extractionConfig} from '../support/extraction-config.js';
import {migrate} from '../../src/db/migrate.js';
import {transaction, type Scope} from '../../src/modules/identity/store.js';
import {poolFor} from '../../src/plugins/dependencies.js';
import {buildApiServer} from '../../src/apps/api-server.js';
import {RagIngestionJobs} from '../../src/modules/rag/jobs.js';
import {RagIngestionRepository} from '../../src/modules/rag/repository.js';
import {ResourceClaims} from '../../src/modules/storage/resource-claims.js';
import {RedisTemporaryUploads} from '../../src/modules/storage/temporary-uploads.js';
import {enqueueInitialOutline,RecordingOutlineJobs} from '../../src/modules/funasr/recording-outline.js';
import {AssetFileExtractionJobs} from '../../src/modules/content-assets/file-extraction.js';
import {ContentAssetIndexJobs} from '../../src/modules/ingestion/jobs.js';
import {ContentAssetService} from '../../src/modules/content-assets/service.js';
import {TaskService} from '../../src/modules/tasks/service.js';
import { createTaskScheduler } from '../../src/apps/task-workflows.js';
import {BillingService} from '../../src/modules/billing/service.js';
import {TextIngestionService} from '../../src/modules/text-ingestion/service.js';
import {TextIngestionJobs} from '../../src/modules/text-ingestion/jobs.js';
import {mockOssUploadConfig,MockOssStorageAdapter,testOssConfig} from '../support/oss-upload.js';
import {StorageService} from '../../src/modules/storage/service.js';
import {mockKnowledgeIndex} from '../support/kb-index.js';
import {insertFixtureUser,insertFixtureSession,testJwtEnv} from './jwt-fixture.js';
import { fixtureScopeHeaders } from './jwt-fixture.js';
import { plainText } from '../../src/lib/link-extraction/index.js';
import {sampleOfficePackage,sampleExtraction,samplePdf} from '../support/document-extraction.js';
import {DocumentExtractionClient,type ExtractionResponse,type FileContext} from '../../src/integrations/document-extraction.js';
import type {Attempt} from '../../src/modules/tasks/engine.js';
import {RagQueryService} from '../../src/modules/rag/query-service.js';
import {knowledgeIndex} from '../../src/modules/kb/profile.js';
import {kbSourceProgress} from '../../src/modules/kb/source-status.js';
import {ProcessingNodes} from '../../src/modules/processing-nodes/service.js';
import {createWorkerAckPools} from '../../src/apps/worker.js';
import {DocumentAckNodePoolStore} from '../../src/modules/processing-nodes/document-ack.js';
import {loadDocumentAckConfig} from '../../src/config/document-ack.js';
import {ComputeStatusCache} from '../../src/modules/processing-nodes/compute-status.js';
import type {AckNodePoolSize} from '../../src/integrations/funasr-compute/ack-node-pool.js';
import {ParserExecutionDeferred,ParserExecutionError} from '../../src/lib/document-parser-machine/index.js';
import type {KbSnapshot} from '../../src/modules/kb/types.js';
import {decodeDocumentReference,encodeDocumentReference} from '../../src/modules/ingestion/document-reference.js';
import * as externalDocuments from '../../src/modules/ingestion/external-document.js';
import {configureTestMilvus} from '../support/milvus.js';
import {withTraceId} from '../../src/lib/trace.js';
import {AliyunOssStorageAdapter} from '../../src/integrations/object-storage/aliyun-oss.js';
import OSS from 'ali-oss';

const database=process.env.TEST_DATABASE_MIGRATION_URL,redisUrl=process.env.REDIS_QUEUE_URL;
if(!database||!/^huahuo_test_/.test(new URL(database).pathname.slice(1))||!redisUrl||!['127.0.0.1','localhost'].includes(new URL(redisUrl).hostname)||Number(new URL(redisUrl).pathname.slice(1))<10)throw new Error('ISOLATED_REAL_DEPENDENCIES_REQUIRED');
const root=poolFor(loadConfig('migrate',{DATABASE_URL:database})),redis=new Redis(redisUrl,{lazyConnect:true,maxRetriesPerRequest:0});redis.on('error',()=>undefined);
const directory=await mkdtemp(join(tmpdir(),'document-extraction-test-'));
const photoFixture=process.env.TEST_PHOTO_OCR_FIXTURE;
const realPhotoFiles=photoFixture ? (await readdir(photoFixture)).filter(name=>/^source\.(png|jpe?g)$/iu.test(name)) : ['source.png'];
if(realPhotoFiles.length!==1)throw new Error('EXPECTED_ONE_PHOTO_FIXTURE');
const realPhotoName=realPhotoFiles[0]!;
const photoName='unit-photo.png';
const photoMime='image/png';
const photoBytes=Buffer.from('fixture photo bytes');
const expectedPhotoText='截图中的文字';
const pdf=Buffer.from('%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF');
type Scenario='success'|'blank-file'|'pending'|'get-error'|'unknown-post'|'accepted-without-reply'|'failed-file'|'failed-docling-file'|'failed-office-file'|'rejected-file'|'cancel-error';
let scenario:Scenario='success',baseUrl='',postCount=0,sourceReads=0,deleteCount=0,failGet=false;
let hold=false,lastResponse:ExtractionResponse|undefined,autoCallback=true,getCount=0;
let deliverCallback:((url:string,jobId:string,result:ExtractionResponse)=>Promise<void>)|undefined;
let onGet:(()=>Promise<void>)|undefined;
let beforeAsyncReply:(()=>Promise<void>)|undefined;
let replyJobId:string|undefined;
let submissionClock:number|undefined;
let expectedDocumentFileName = 'source.pdf';
let expectedDocumentBytes = pdf;
let extractedFixtureText: string | undefined;
const requests:Array<{inputs:Array<{kind:string;uri:string;mime_type:string}>;contexts:Array<FileContext|null>;config:unknown;traceId?:string}> = [];
const remoteJobs=new Map<string,{response:ExtractionResponse;cancelled:boolean;consumed?:boolean;callbackUrl:string}>();
const errors:unknown[]=[];
let chatInputs: string[] | undefined;
let interpretImage: ((request:{imageUrl:string;prompt:string},session:unknown)=>Promise<string>)|undefined;
let fileStoreStatuses:number[]|undefined;
let fileStoreCalls=0;
const server=createServer((req,res)=>{void(async()=>{
 req.url=req.url?.replace(/^\/node-[^/]+/,'');
 if(req.url==='/bulk' && fileStoreStatuses){
  const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));
  const lines=Buffer.concat(chunks).toString().trim().split('\n').map(line=>JSON.parse(line));
  fileStoreCalls++;
  const status=fileStoreStatuses.shift()??200;
  if(status!==200){res.writeHead(status).end('fixture index failure');return;}
  res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({errors:false,skipped_lines:0,
    items:[{bulk:{table:'huahuo_file_document_chunks_v1',status:200,created:lines.filter(line=>line.insert).length}}]}));
  return;
 }
 if(req.url==='/api/agents/huox/stream' && chatInputs){
  const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));
  const text=JSON.parse(Buffer.concat(chunks).toString()).messages[0].content;
  const previous=chatInputs.at(-1);chatInputs.push(text);
  const answer=previous?.includes('3000000.00')?'3000000.00':'文档包含一张金额表';
  res.writeHead(200,{'content-type':'text/event-stream'}).end(
   'data: '+JSON.stringify({type:'text-delta',payload:{text:answer}})+'\n\n'+
   'data: '+JSON.stringify({type:'finish',payload:{stepResult:{reason:'stop'}}})+'\n\n');return;
 }
 if(req.url==='/internal/v1/image-interpretations'&&req.method==='POST'&&interpretImage){
  const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));
  const text=await interpretImage(JSON.parse(Buffer.concat(chunks).toString()),req.headers['x-huahuo-session-id']);
  res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({text}));return;
 }
 if(req.url?.startsWith('/source.')){sourceReads++;res.writeHead(200,{'content-type':'application/pdf'});res.end(pdf);return;}
 const url=new URL(req.url??'/', 'http://fixture');
 const jobMatch=/^\/jobs\/([A-Za-z0-9_-]+)(?:\/(result|ack))?$/.exec(url.pathname);
 const submitBy=url.searchParams.get('submit_before');
 const identifiedId=req.method==='PUT'&&jobMatch&&submitBy?jobMatch[1]:undefined;
 if(jobMatch&&!identifiedId){
  if(req.method==='GET')getCount++;
  const job=remoteJobs.get(jobMatch[1]!);if(!job){
   if(submitBy){
    const expired=Number(submitBy)<=(submissionClock??Date.now());
    res.writeHead(expired?410:404,{'content-type':'application/json'});
    res.end(JSON.stringify({job_id:jobMatch[1],state:expired?'submission_expired':'missing'}));return;
   }
   res.writeHead(404);res.end('{}');return;
  }
  if(req.method==='DELETE'){deleteCount++;job.cancelled=true;if(scenario==='cancel-error'){scenario='success';res.writeHead(503);res.end('{}');return;}}
  await onGet?.();
  if(failGet&&req.method==='GET'){failGet=false;res.writeHead(503);res.end('{}');return;}
  const state=job.cancelled?'cancelled':hold?'running':'completed';
  if(jobMatch[2]==='ack'){
   if(state==='running'){res.writeHead(409);res.end('{}');return;}
   job.consumed=true;res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({job_id:jobMatch[1],state,result_state:'consumed'}));return;
  }
  if(jobMatch[2]==='result'){
   if(job.consumed){res.writeHead(410);res.end('{}');return;}
   res.writeHead(state==='running'?202:200,{'content-type':'application/json'});
   res.end(JSON.stringify({job_id:jobMatch[1],state,...(state==='completed'?{result:job.response}:{})}));
   if(state!=='running')job.consumed=true;return;
  }
  res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({job_id:jobMatch[1],state,result_state:job.consumed?'consumed':state==='running'?'pending':'available'}));return;
 }
 if(identifiedId||req.method==='POST'&&['/extract','/extract-async'].includes(req.url??'')){
  postCount++;const parts:Buffer[]=[];for await(const b of req)parts.push(Buffer.from(b));
  let contexts:(FileContext|null)[],callbackUrl:string;
  let recognized:string|undefined;
  const contentType=req.headers['content-type']!;
  if(contentType.startsWith('multipart/form-data;')){
   const form=await new Response(Buffer.concat(parts),{headers:{'content-type':contentType}}).formData();
   const file=form.get('files') as File;
   const bytes=Buffer.from(await file.arrayBuffer());
   if(file.name===photoName){
    expect(file.type).toBe(photoMime);expect(bytes).toEqual(photoBytes);
    recognized=expectedPhotoText;
   }else{expect(file.name).toBe(expectedDocumentFileName);expect(bytes).toEqual(expectedDocumentBytes);}
   const config=JSON.parse(String(form.get('config')));
   contexts=JSON.parse(String(form.get('file_contexts')));
   callbackUrl=String(form.get('callback_url'));
   requests.push({inputs:[],contexts,config});
  }else{
   expect(contentType).toBe('application/json');
   const payload=JSON.parse(Buffer.concat(parts).toString()) as {inputs:Array<{kind:string;uri:string;mime_type:string}>;file_contexts:FileContext[];config?:unknown;callback_url:string};
   contexts=payload.file_contexts;callbackUrl=payload.callback_url;
   expect(payload.inputs).toHaveLength(contexts.length);
   expect(payload.inputs[0]).toMatchObject({kind:'uri',mime_type:expect.any(String)});
   expect(new URL(payload.inputs[0]!.uri).protocol).toMatch(/^https?:$/);
   expect(payload).not.toHaveProperty('files');
   requests.push({inputs:payload.inputs,contexts,config:payload.config??null,traceId:typeof req.headers['x-trace-id']==='string'?req.headers['x-trace-id']:undefined});
  }
  recognized ??= extractedFixtureText;
  let body:ExtractionResponse=recognized===undefined ? sampleExtraction(contexts[0]!) :
   {summary:{inputs:1,results:1,errors:0},results:[{input_index:0,content:recognized,...contexts[0],content_format:'kb-markdown-v1',images:[],kb:{uploaded_resources:[]}}],errors:[]};lastResponse=body;
  if (expectedDocumentFileName && /\.(pdf|pptx)$/iu.test(expectedDocumentFileName))
   body.results[0]!.metadata={pages:{total_count:350,returned_count:350}};
  if(scenario==='blank-file')body.results[0]!.content='';
  if(scenario==='unknown-post'){
   if(identifiedId){res.destroy();return;}
   res.writeHead(503);res.end('{}');return;
  }
  if(['failed-file','failed-docling-file','failed-office-file','rejected-file'].includes(scenario)){
   const failed=scenario==='failed-docling-file'
    ? {input_index:0,error:'ValueError',message:'Document conversion did not complete'}
    : scenario==='failed-office-file'
    ? {input_index:0,error:'RuntimeError',message:'Document conversion or confirmed resource upload failed'}
    : scenario==='rejected-file'
    ? {input_index:0,error:'ValueError',message:'Input document is invalid',code:'DOCUMENT_EXTRACTION_INPUT_INVALID',stage:'input',retryable:false}
    : {index:0,error:'temporary file failure'};
   scenario='success';body={summary:{inputs:1,results:0,errors:1},results:[],errors:[failed]};
  }
  if(identifiedId||req.url==='/extract-async'){
   const id=identifiedId??randomUUID();expect(new URL(callbackUrl).origin).toBe('http://api.internal.test');expect(new URL(callbackUrl).pathname).toMatch(/^\/internal\/v1\/document-parser\/callbacks\//);remoteJobs.set(id,{response:body,cancelled:false,callbackUrl});
   if(scenario==='accepted-without-reply'){
    if(identifiedId){res.destroy();return;}
    res.writeHead(503);res.end('{}');return;
   }
   await beforeAsyncReply?.();if(autoCallback)await deliverCallback!(callbackUrl,id,body);res.writeHead(202);res.end(JSON.stringify({job_id:replyJobId??id}));return;
  }
  res.writeHead(200);res.end(JSON.stringify(body));return;
 }
 res.writeHead(404);res.end('{}');
 })().catch(error=>{errors.push(error);res.writeHead(500);res.end('{}');});});
let originalNodes:Record<string,unknown>[]=[];
beforeAll(async()=>{vi.spyOn(OSS.prototype,'request').mockRejectedValue(new Error('OSS_NETWORK_FORBIDDEN'));await migrate(loadConfig('migrate',{DATABASE_URL:database}));await redis.connect();originalNodes=(await root.query('SELECT * FROM processing_nodes')).rows;await new Promise<void>(done=>server.listen(0,'127.0.0.1',done));const address=server.address();if(!address||typeof address==='string')throw new Error('TEST_ADDRESS');baseUrl=`http://127.0.0.1:${address.port}`;});
afterAll(async()=>{await root.query('UPDATE runtime_configuration SET "values"=\'{}\',revision=revision+1');await root.query('DELETE FROM processing_nodes');for(const row of originalNodes)await root.query('INSERT INTO processing_nodes(id,config,revision,created_at,updated_at) VALUES($1,$2,$3,$4,$5)',[row.id,JSON.stringify(row.config),row.revision,row.created_at,row.updated_at]);redis.disconnect();await root.end();await new Promise<void>(done=>server.close(()=>done()));await rm(directory,{recursive:true,force:true});});

async function setup(mode:'sync'|'async',state:Scenario='success',realKeyword=false,serviceDefaults=false,extra:Record<string,string>={},sharedFiles=false){
 expectedDocumentFileName='source.pdf';
 expectedDocumentBytes=pdf;
 extractedFixtureText=undefined;
 scenario=state;autoCallback=['success','failed-file','failed-docling-file','failed-office-file','rejected-file'].includes(state);getCount=0;postCount=0;sourceReads=0;deleteCount=0;failGet=state==='get-error';hold=state==='pending'||state==='cancel-error';onGet=undefined;beforeAsyncReply=undefined;replyJobId=undefined;submissionClock=undefined;requests.splice(0);errors.splice(0);remoteJobs.clear();
 const prefix='extract_'+randomUUID().replaceAll('-','');
 const env={...testJwtEnv,APP_ENV:'test',LOG_LEVEL:'silent',APP_PUBLIC_BASE_URL:'http://api.test',API_SERVICE_BASE_URL:'http://api.internal.test',ADMIN_PUBLIC_BASE_URL:'http://admin.test',APP_TOKEN_SECRET:'a'.repeat(48),ADMIN_SESSION_SECRET:'b'.repeat(48),REDIS_CACHE_URL:process.env.REDIS_CACHE_URL,REDIS_QUEUE_URL:redisUrl,REDIS_KEY_PREFIX:prefix,
  RAG_PROVIDER_MODE:'mock',ALLOW_MOCK_PROVIDERS:'true',RAG_SOURCE_ALLOWED_HOSTS:'127.0.0.1,fixture-assets.oss-cn-beijing.aliyuncs.com',STORAGE_DRIVER:'local',STORAGE_LOCAL_ROOT:join(directory,prefix),ASSET_GRAPH_REVIEW_PROVIDER:'deepseek',...extra,
  };
 const apiConfig=loadConfig('api-server',{...env,DATABASE_URL:process.env.TEST_DATABASE_API_URL}),workerConfig=loadConfig('worker',{...env,DATABASE_URL:process.env.TEST_DATABASE_WORKER_URL});
 if(realKeyword)for(const cfg of [apiConfig,workerConfig])configureTestMilvus(cfg);
 if(sharedFiles&&process.env.TEST_MANTICORE_URL){
  apiConfig.manticore={url:process.env.TEST_MANTICORE_URL,token:process.env.TEST_MANTICORE_READER!};
  workerConfig.manticore={url:process.env.TEST_MANTICORE_URL,token:process.env.TEST_MANTICORE_WRITER!};
 }
 const extraction=extractionConfig(mode);if(!extraction.enabled)throw Error('TEST_CONFIG_REQUIRED');
 await root.query('UPDATE runtime_configuration SET "values"=\'{}\',revision=revision+1');
 const documentApi={mode:'async' as const,parameters:serviceDefaults?null:extraction.parameters,timeoutSeconds:3120,pollMs:100,maxResponseBytes:67108864};
 await root.query('DELETE FROM processing_nodes');
 const nodeId=randomUUID(),nodePrefix=prefix+':processing-node:{'+nodeId+'}';
 await root.query('INSERT INTO processing_nodes(id,config) VALUES($1,$2)',[nodeId,JSON.stringify({documentApi,name:'loopback parser',capabilities:['document'],resourceClass:'cpu',mode:'always-on',regionId:null,instanceId:null,privateIp:null,baseUrl:baseUrl+'/node-'+prefix,healthPath:'',tokenEnv:null,eciFallback:null,concurrency:1,idleSeconds:60,startupSeconds:600,queueSeconds:3600})]);
 apiConfig.rag.enabled=true;workerConfig.rag.enabled=true;
 const apiPool=poolFor(apiConfig),workerPool=poolFor(workerConfig),storage=new MockOssStorageAdapter(workerConfig.storageLocalRoot),memory=mockKnowledgeIndex();
 const deps={index:(snapshot:KbSnapshot)=>realKeyword?knowledgeIndex(apiConfig,snapshot):memory.keyword,
  embedding:()=>{throw new Error('DOCUMENT_PATH_MUST_NOT_USE_EMBEDDING');},tokenizer:()=>{throw new Error('DOCUMENT_PATH_MUST_NOT_USE_MODEL_TOKENIZER');}};
 const pipeline=new RagIngestionJobs(workerPool,workerConfig,storage,{kb:deps});
 const engine=createTestTaskEngine(workerPool, 120000, { rag: pipeline });
 const userId=await insertFixtureUser(root),sessionId=randomUUID(),workspaceId=randomUUID();const bearer=await insertFixtureSession(root,userId,sessionId);
 await root.query("INSERT INTO workspaces(id,user_id,display_name,is_default,bootstrap_receipt_id) VALUES($1,$2,'Extraction test',true,$3)",[workspaceId,userId,randomUUID()]);
 const uploads=new RedisTemporaryUploads(apiConfig),claims=new ResourceClaims(apiConfig,uploads);
 const scope={userId,sessionId,authMethod:'bearer' as const,traceId:randomUUID()},repository=new RagIngestionRepository(apiPool,apiConfig,claims);
 const api=await buildApiServer({config:apiConfig});
 deliverCallback=async(url,id,result)=>{const target=new URL(url),response=await api.inject({method:'POST',url:target.pathname+target.search,payload:{event:'extraction.completed',event_id:randomUUID(),job_id:id,state:'completed',result}});expect(response.statusCode,response.body).toBe(200);if(target.searchParams.has('traceId')){expect(response.headers['x-trace-id']).toBe(target.searchParams.get('traceId'));expect(response.json().traceId).toBe(target.searchParams.get('traceId'));}};
 const start=async(ossUrl=baseUrl+'/source.pdf')=>{
  const response=await api.inject({method:'POST',url:'/api/v1/rag/ingestions',headers:{...fixtureScopeHeaders(bearer),'x-idempotency-key':randomUUID()},payload:{ossUrl,fileName:'source.pdf',mimeType:'application/pdf'}});
  expect(response.statusCode,response.body).toBe(200);return response.json().data as {jobId:string;documentVersionId:string};
 };
 const attempt=async(id:string)=>vi.waitFor(async()=>{const a=await engine.claim(id,randomUUID());expect(a,a?undefined:JSON.stringify((await root.query('SELECT state,attempt_no,max_attempts,available_at,clock_timestamp() AS clock,external_state FROM tasks WHERE id=$1',[id])).rows)).not.toBeNull();return a!;},{interval:20,timeout:3000});
 const run=(a:Attempt,executor=engine)=>withTraceId(a.task.trace_id,async()=>{for(let phase=0;phase<6;phase++){try{await executor.execute(a);}catch(error){const e=error as {code?:string;retryable?:boolean};await executor.fail(a,e.code??'TEST_FAILED',e.retryable!==false);return error;}
  const row=(await root.query('SELECT queue,state FROM tasks WHERE id=$1',[a.task.id])).rows[0];
  if(a.task.queue==='extraction'&&row.queue==='indexing'&&row.state==='queued'){a=await attempt(a.task.id);continue;}
  const ready=(await root.query('SELECT 1 FROM document_parse_callbacks WHERE task_id=$1 AND terminal_state IS NOT NULL AND NOT consumed',[a.task.id])).rowCount;
  if(!ready||!['waiting_external','reconciling'].includes(row.state))return undefined;a=await attempt(a.task.id);
 }throw Error('TEST_PHASE_LIMIT');});
 const runDue=async(id:string)=>{
  await root.query('UPDATE tasks SET available_at=now() WHERE id=$1',[id]);
  return run(await attempt(id));
 };
 const task=async(id:string)=>(await root.query('SELECT * FROM tasks WHERE id=$1',[id])).rows[0];
 const completeRemote=async(id:string)=>{
  const jobId=decodeDocumentReference((await task(id)).external_reference)?.jobId;
  expect(jobId).toBeDefined();
  const job=remoteJobs.get(jobId!)!;
  await deliverCallback!(job.callbackUrl,jobId!,job.response);
  await run(await attempt(id));
  expect(await task(id)).toMatchObject({state:'succeeded'});
 };
 const close=async()=>{
  deliverCallback=undefined;onGet=undefined;beforeAsyncReply=undefined;
  await api.close();await pipeline.close();await uploads.close();
  await Promise.all([apiPool.end(),workerPool.end()]);
  // Some fault cases intentionally leave asynchronous work. The next suite's
  // Scheduler shares this disposable database, even with a different Redis prefix.
  await root.query(`WITH fixture_tasks AS (DELETE FROM tasks WHERE user_id=$1 RETURNING id)
    DELETE FROM task_outbox WHERE task_id IN (SELECT id FROM fixture_tasks)`,[userId]);
  await root.query('UPDATE content_events SET graph_due_at=NULL WHERE user_id=$1 AND graph_due_at IS NOT NULL',[userId]);
  const keys=await redis.keys(prefix+':*');if(keys.length)await redis.del(...keys);
 };
 return {apiConfig,workerConfig,apiPool,workerPool,storage,uploads,deps,pipeline,engine,scope,workspaceId,bearer,repository,api,start,attempt,run,runDue,task,completeRemote,close,prefix,nodePrefix,nodeId,documentApi};
}

// These tests assert native PDF output. A shared CI runner can spend more
// than the production two-second probe budget starting the PDF worker.
// The separate timeout/fallback cases still exercise the real deadline.
async function withColdPdfWorker<T>(run: () => Promise<T>): Promise<T> {
 const timeout=AbortSignal.timeout.bind(AbortSignal);
 const deadline=vi.spyOn(AbortSignal,'timeout').mockImplementation(ms=>timeout(ms===2_000?10_000:ms));
 try{return await run();}finally{deadline.mockRestore();}
}

async function pendingDelay(taskId: string) {
 const {rows:[row]}=await root.query<{ ms:number }>(`SELECT (extract(epoch FROM (available_at-created_at))*1000)::double precision AS ms
  FROM task_outbox WHERE task_id=$1 AND status='pending'`,[taskId]);
 return row?.ms;
}

// These queue tests represent a known native upload that requires Docling.
// Use CSV so admission can be registered without an initial PDF probe.
function ownedAckCsv(s: Awaited<ReturnType<typeof setup>>) {
 Object.assign(s.apiConfig,mockOssUploadConfig(s.apiConfig));
 Object.assign(s.workerConfig,mockOssUploadConfig(s.workerConfig));
 const storage=new StorageService(s.apiPool,s.apiConfig,s.storage,s.uploads);
 const fileName='source.csv',mimeType='text/csv',bytes=Buffer.from('Name,Quantity\nApples,3\n');
 expectedDocumentFileName=fileName;
 expectedDocumentBytes=bytes;
 return async()=>{
  const upload=await storage.createUpload(s.scope,{fileName,mimeType,sizeBytes:BigInt(bytes.length)},randomUUID());
  await s.storage.uploadPart(upload.uploadUrl,bytes);
  await storage.complete(s.scope,upload.uploadId,randomUUID());
  const {url}=await storage.playback(s.scope,upload.resourceId);
  return s.repository.create(s.scope,{ossUrl:url,fileName,mimeType,sourceResourceId:upload.resourceId});
 };
}

// The indexer constructs its own reader from the environment. Keep that
// reader on the same disposable storage as the parser artifacts.
function localArtifactReader(s: Awaited<ReturnType<typeof setup>>) {
 return vi.spyOn(AliyunOssStorageAdapter.prototype,'read').mockImplementation(async key=>{
  if(!key.startsWith('extractions/'))throw new Error('SOURCE_READ_FORBIDDEN');
  return s.storage.read(key);
 });
}

async function useLegacyPhotoJob(taskId:string, resourceId:string, objectKey:string, objectVersion:string, fileName:string, mimeType:string) {
 await root.query(`UPDATE task_inputs SET body=(body::jsonb - 'resourceIds' || jsonb_build_object(
   'source','single-image','resourceId',$2::text,'objectKey',$3::text,'objectVersion',$4::text,'fileName',$5::text,'mimeType',$6::text))::text WHERE id=$1`,
  [taskId,resourceId,objectKey,objectVersion,fileName,mimeType]);
 // Legacy writers used the outline flag to track the OCR job as well.
 await root.query(`UPDATE content_assets SET initial_outline_pending=true
  WHERE content_asset_id=(SELECT content_asset_id FROM content_jobs WHERE task_id=$1)`,[taskId]);
 await root.query("UPDATE content_jobs SET provider='image-ocr' WHERE task_id=$1",[taskId]);
}

async function adoptGraphOutline(assets: ContentAssetService, scope: Scope, id: string, text: string) {
 const a=await assets.getContentAsset(scope,id),run=randomUUID();
 await root.query(`INSERT INTO ai_template_runs(id,user_id,scene_key,item_key,template_version,content_asset_id,source_revision,
   idempotency_key,request_hash,state,result_text,trace_id,deadline_at,finished_at) VALUES($1,$2,'content_asset_outline',
   'general',1,$3,$4,$1::uuid::text,'fixture','succeeded',$5,'test',now(),now())`,
   [run,scope.userId,id,a.parts.raw!.partRevisionId,text]);
 await assets.selectOutline(scope,id,run,a.etag,randomUUID());
 return run;
}

describe('document workflows with isolated PostgreSQL, Redis and local storage',()=>{
 it.each([
  ['source.pdf', 'application/pdf'],
  ['original.TXT', 'text/plain'],
  ['source.csv', 'text/csv'],
  ['source.html', 'text/html'],
  ['source.HTM', 'text/html'],
 ])('prepares and reuses chat attachments, reads the selected old message, then releases the last reference (%s)',async(fileName,mimeType)=>{
  const s=await setup('async');
  const config=mockOssUploadConfig(s.apiConfig), workerConfig=mockOssUploadConfig(s.workerConfig);
  const documentAck=loadDocumentAckConfig({
   APP_ENV:'test',PROCESSING_NODE_DOCUMENT_ACK_ENABLED:'true',
   PROCESSING_NODE_DOCUMENT_ACK_REGION_ID:'cn-beijing',PROCESSING_NODE_DOCUMENT_ACK_CLUSTER_ID:'c0123456789',
   PROCESSING_NODE_DOCUMENT_ACK_POOL_ID:'np0123456789',
   PROCESSING_NODE_DOCUMENT_ACK_ENDPOINTS:'http://chat-parser-primary.fixture.svc:8000,http://chat-parser-secondary.fixture.svc:8000',
  })!;
  config.processingNodes={...config.processingNodes,documentAck};
  const storage=new StorageService(s.apiPool,config,s.storage,s.uploads);
  const chat=new ChatAttachments(s.apiPool,new ResourceClaims(config,s.uploads),storage,config,new BillingService(s.apiPool,config));
  const files=new ChatAttachmentJobs(s.workerPool,workerConfig,s.storage);
  const engine=createTestTaskEngine(s.workerPool,120_000,{chatAttachments:files,storage:new StorageJobs(s.workerPool,s.storage,workerConfig)});
  const threadId=randomUUID();
  const draft={threadId,messageId:randomUUID()};
  const followup={threadId,messageId:randomUUID()};
  const balance=async()=>Number((await root.query('SELECT storage_used_bytes FROM users WHERE id=$1',[s.scope.userId])).rows[0].storage_used_bytes);
  const original=async(fileName:string,mimeType:string,data:Buffer)=>{
   const upload=await storage.createUpload(s.scope,{fileName,mimeType,sizeBytes:BigInt(data.length)},randomUUID());
   await s.storage.uploadPart(upload.uploadUrl,data);
   await storage.complete(s.scope,upload.uploadId,randomUUID());
   return upload.resourceId;
  };
  try {
   const paginated=mimeType==='application/pdf';
   extractedFixtureText='# 聊天专用材料\n'+'已读取正文📦\n'.repeat(10_200)+'第 201 页后的末尾原文';
   const document=paginated ? pdf : Buffer.from(extractedFixtureText,'utf8');
   expectedDocumentFileName=fileName;
   expectedDocumentBytes=document;
   const baseline=await balance();
   const resourceId=await original(fileName,mimeType,document);
   const png=Buffer.from('89504e470d0a1a0a0000000d49484452','hex');
   const imageId=await original('image.png','image/png',png);
   const request={...draft,resourceId};
   const secondDraft={threadId,messageId:randomUUID(),resourceId};
   const [first,repeated,image,shared]=await Promise.all([
    chat.prepare(s.scope,request),chat.prepare(s.scope,request),chat.prepare(s.scope,{...draft,resourceId:imageId}),
    chat.prepare(s.scope,secondDraft),
   ]);
   expect(first).toMatchObject({state:'processing',kind:'document',taskId:expect.any(String)});
   const requiresParser=!paginated&&mimeType!=='text/plain';
   expect(await s.task(first.taskId!)).toMatchObject({pending_document_node_id:requiresParser?documentAck.queueId:null});
   await expect(new DocumentAckNodePoolStore(s.workerPool,documentAck).counts()).resolves.toEqual({queued:requiresParser?1:0,active:0});
   expect(repeated.taskId).toBe(first.taskId);
   expect(shared.taskId).toBe(first.taskId);
   await chat.removeDraft(s.scope,secondDraft);
   expect(image).toMatchObject({kind:'image',state:'ready'});
   expect(await balance()).toBe(baseline+document.length+png.length);
   expect((await root.query('SELECT resource_id FROM chat_attachment_contents WHERE user_id=$1',[s.scope.userId])).rows).toEqual([{resource_id:resourceId}]);
   const otherUser=await insertFixtureUser(root),otherSession=randomUUID();
   await insertFixtureSession(root,otherUser,otherSession);
   await expect(chat.prepare({...s.scope,userId:otherUser,sessionId:otherSession},request)).rejects.toMatchObject({statusCode:404});
   await s.run(await s.attempt(first.taskId!),engine);
   expect(await s.task(first.taskId!)).toMatchObject({state:'succeeded'});
   expect(requests).toHaveLength(1);
   expect(requests[0]!.config).toEqual({ocr_enabled:paginated,export_images:false});
   const ready=await chat.prepare(s.scope,{...request,statusOnly:true});
   expect(ready).toMatchObject({state:'ready'});
   if (paginated) expect(ready).toMatchObject({pageCount:350});
   else expect(ready).not.toHaveProperty('pageCount');
   const overQuotaId=await original('over-quota.txt','text/plain',Buffer.from('another document'));
   config.storageQuotaBytes=await balance();
   const counts=async()=>(await root.query(`SELECT
     (SELECT count(*) FROM resources WHERE user_id=$1) AS resources,
     (SELECT count(*) FROM resource_refs WHERE user_id=$1) AS refs,
     (SELECT count(*) FROM tasks WHERE user_id=$1) AS tasks,
     (SELECT count(*) FROM storage_reservations WHERE user_id=$1 AND status='confirmed') AS confirmed
   `,[s.scope.userId])).rows[0];
   const beforeQuotaFailure=await counts();
   expect(beforeQuotaFailure).toMatchObject({resources:'2',refs:'2',confirmed:'2'});
   await expect(chat.prepare(s.scope,{...request,resourceId:overQuotaId})).rejects.toMatchObject({
    statusCode:409,code:'STORAGE_QUOTA_EXCEEDED',
   });
   expect(await counts()).toEqual(beforeQuotaFailure);
   expect(await balance()).toBe(config.storageQuotaBytes);
   const sent={...draft,attachments:[{resourceId},{resourceId:imageId}]};
   expect((await chat.commit(s.scope,sent)).attachments.map(item=>item.resourceId)).toEqual([resourceId,imageId]);
   expect(await s.uploads.get(resourceId)).toBeUndefined();
   expect((await chat.commit(s.scope,sent)).attachments).toHaveLength(2);
   await expect(chat.read(s.scope,{...followup,resourceId})).rejects.toMatchObject({statusCode:404});
   await chat.commit(s.scope,{...followup,attachments:[{resourceId,sourceMessageId:draft.messageId}]});
   const abandoned={threadId,messageId:randomUUID(),resourceId};
   expect(await chat.prepare(s.scope,abandoned)).toMatchObject({state:'ready',taskId:first.taskId});
   await root.query(`UPDATE resource_refs SET created_at=now()-interval '25 hours'
     WHERE user_id=$1 AND ref_kind='agent_chat_draft' AND ref_id_external=$2`,
   [s.scope.userId,threadId+'/'+abandoned.messageId]);
   await cleanExpiredAttachmentDrafts(s.workerPool);
   await expect(chat.prepare(s.scope,{...abandoned,statusOnly:true})).rejects.toMatchObject({statusCode:404});
   const head=await chat.read(s.scope,{...followup,resourceId});
   const characters=[...extractedFixtureText];
   expect(head).toMatchObject({text:characters.slice(0,50_000).join(''),totalChars:characters.length,truncated:true});
   expect((await root.query('SELECT content_text FROM chat_attachment_contents WHERE resource_id=$1 AND user_id=$2',
    [resourceId,s.scope.userId])).rows[0].content_text).toBe(extractedFixtureText);
   expect(await balance()).toBe(baseline+document.length+png.length);
   expect((await root.query('SELECT 1 FROM content_assets WHERE user_id=$1',[s.scope.userId])).rowCount).toBe(0);
   expect((await root.query("SELECT 1 FROM tasks WHERE user_id=$1 AND (queue='indexing' OR kind='content-asset.initial-outline')",[s.scope.userId])).rowCount).toBe(0);
   const independent={threadId:randomUUID(),messageId:randomUUID(),resourceId};
   expect(await chat.prepare(s.scope,independent)).toMatchObject({state:'ready',taskId:first.taskId});
   await chat.commit(s.scope,{...independent,attachments:[{resourceId}]});
   await transaction(s.workerPool,tx=>releaseThreadAttachments(tx,s.scope.userId,threadId));
   expect(await chat.read(s.scope,independent)).toMatchObject({state:'ready'});
   expect(await balance()).toBe(baseline+document.length+png.length);
   expect((await root.query('SELECT 1 FROM storage_jobs WHERE resource_id=$1',[resourceId])).rowCount).toBe(0);
   await transaction(s.workerPool,tx=>releaseThreadAttachments(tx,s.scope.userId,independent.threadId));
   const deletion=(await root.query('SELECT task_id FROM storage_jobs WHERE resource_id=$1',[resourceId])).rows[0].task_id;
   const remove=vi.spyOn(s.storage,'remove').mockRejectedValueOnce(new Error('TEST_OBJECT_REMOVE_FAILED'));
   expect(await s.run(await s.attempt(deletion),engine)).toMatchObject({code:'STORAGE_DELETE_UNAVAILABLE',retryable:true,cause:{message:'TEST_OBJECT_REMOVE_FAILED'}});
   expect(await balance()).toBe(baseline+document.length+png.length);
   await root.query('UPDATE tasks SET available_at=now() WHERE id=$1',[deletion]);
   expect(await s.run(await s.attempt(deletion),engine)).toBeUndefined();
   expect(await balance()).toBe(baseline+png.length);
   expect(remove).toHaveBeenCalledTimes(2);
   expect((await root.query('SELECT 1 FROM chat_attachment_contents WHERE resource_id=$1',[resourceId])).rowCount).toBe(0);
  } finally {
   await files.close();
   await s.close();
  }
 },20_000);
 it('stores all pages for a lightweight chat attachment without requesting an ACK node',async()=>{
  const s=await setup('async','success',false,true,{
   PROCESSING_NODE_DOCUMENT_ACK_ENABLED:'true',
   PROCESSING_NODE_DOCUMENT_ACK_REGION_ID:'cn-beijing',
   PROCESSING_NODE_DOCUMENT_ACK_CLUSTER_ID:'c'+randomUUID().replaceAll('-',''),
   PROCESSING_NODE_DOCUMENT_ACK_POOL_ID:'np'+randomUUID().replaceAll('-',''),
   PROCESSING_NODE_DOCUMENT_ACK_ENDPOINTS:'http://chat-parser-primary.fixture.svc:8000,http://chat-parser-secondary.fixture.svc:8000',
  });
  const apiConfig=mockOssUploadConfig(s.apiConfig),workerConfig=mockOssUploadConfig(s.workerConfig);
  const storage=new StorageService(s.apiPool,apiConfig,s.storage,s.uploads);
  const chat=new ChatAttachments(s.apiPool,new ResourceClaims(apiConfig,s.uploads),storage,apiConfig,new BillingService(s.apiPool,apiConfig));
  const files=new ChatAttachmentJobs(s.workerPool,workerConfig,s.storage);
  const engine=createTestTaskEngine(s.workerPool,120_000,{chatAttachments:files});
  const original=samplePdf(['First attachment page','Second attachment page']
   .map(line=>'BT /F1 12 Tf 72 720 Td ('+line+') Tj ET'));
  try {
   const upload=await storage.createUpload(s.scope,{
    fileName:'attachment.pdf',mimeType:'application/pdf',sizeBytes:BigInt(original.length),
   },randomUUID());
   await s.storage.uploadPart(upload.uploadUrl,original);
   await storage.complete(s.scope,upload.uploadId,randomUUID());
   const draft={threadId:randomUUID(),messageId:randomUUID(),resourceId:upload.resourceId};
   const receipt=await chat.prepare(s.scope,draft);
   expect(receipt).toMatchObject({state:'processing',taskId:expect.any(String)});
   const taskId=receipt.taskId!;
   expect(await s.task(taskId)).toMatchObject({pending_document_node_id:null});
   expect(await withColdPdfWorker(async()=>s.run(await s.attempt(taskId),engine))).toBeUndefined();
   const task=await s.task(taskId);
   expect(task).toMatchObject({state:'succeeded',pending_document_node_id:null});
   expect(decodeDocumentReference(task.external_reference)).toMatchObject({phase:'complete',local:true});
   expect(await chat.prepare(s.scope,{...draft,statusOnly:true})).toMatchObject({state:'ready',pageCount:2});
   await chat.commit(s.scope,{...draft,attachments:[{resourceId:draft.resourceId}]});
   expect(await chat.read(s.scope,draft)).toMatchObject({
    state:'ready',text:'First attachment page\n\nSecond attachment page\n',truncated:false,
   });
   expect(postCount).toBe(0);
   expect((await root.query('SELECT 1 FROM processing_node_assignments WHERE request_id LIKE $1',[taskId+':parse:%'])).rowCount).toBe(0);
  } finally {
   await files.close();
   await s.close();
  }
 },15_000);
 it('reads only the chat prefix but indexes the full original when imported as an asset',async()=>{
  const realIndex=Boolean(process.env.TEST_MILVUS_ADDRESS);
  const s=await setup('async','success',realIndex,true,{
   PROCESSING_NODE_DOCUMENT_ACK_ENABLED:'true',
   PROCESSING_NODE_DOCUMENT_ACK_REGION_ID:'cn-beijing',
   PROCESSING_NODE_DOCUMENT_ACK_CLUSTER_ID:'c'+randomUUID().replaceAll('-',''),
   PROCESSING_NODE_DOCUMENT_ACK_POOL_ID:'np'+randomUUID().replaceAll('-',''),
   PROCESSING_NODE_DOCUMENT_ACK_ENDPOINTS:'http://chat-parser-primary.fixture.svc:8000,http://chat-parser-secondary.fixture.svc:8000',
  });
  const config=mockOssUploadConfig(s.apiConfig),workerConfig=mockOssUploadConfig(s.workerConfig);
  config.kb.contentAssetEnabled=true;
  workerConfig.kb.contentAssetEnabled=true;
  const claims=new ResourceClaims(config,s.uploads);
  const storage=new StorageService(s.apiPool,config,s.storage,s.uploads);
  const chat=new ChatAttachments(s.apiPool,claims,storage,config,new BillingService(s.apiPool,config));
  const assets=new ContentAssetService(s.apiPool,config.appTokenSecret!,config,undefined,claims);
  const chatJobs=new ChatAttachmentJobs(s.workerPool,workerConfig,s.storage);
  const fileJobs=new AssetFileExtractionJobs(s.workerPool,workerConfig,s.storage,new ContentAssetService(s.workerPool,'',workerConfig));
  const memory=mockKnowledgeIndex();
  const indexJobs=new ContentAssetIndexJobs(s.workerPool,workerConfig,{index:snapshot=>realIndex||workerConfig.manticore?knowledgeIndex(workerConfig,snapshot,undefined,s.workerPool):memory});
  const rag=new RagQueryService(s.apiPool,config,{index:snapshot=>realIndex?knowledgeIndex(config,snapshot,undefined,s.apiPool):memory});
  const engine=createTestTaskEngine(s.workerPool,120_000,{chatAttachments:chatJobs,fileExtraction:fileJobs,contentAssetIndex:indexJobs});
  const marker='ZirconiumAnchor89173';
  const text='A document records the original observations.\n\n'.repeat(1200)+marker+' is the last recorded observation.';
  const fullText=Buffer.from(text,'utf8');
  const recall=()=>rag.query(s.scope,{sourceType:'content_asset',mode:'keyword',query:marker});
  const usedSpace=async()=>Number((await root.query('SELECT storage_used_bytes FROM users WHERE id=$1',[s.scope.userId])).rows[0].storage_used_bytes);
  try {
   const baseline=await usedSpace();
   const upload=await storage.createUpload(s.scope,{fileName:'observations.txt',mimeType:'text/plain',sizeBytes:BigInt(fullText.length)},randomUUID());
   await s.storage.uploadPart(upload.uploadUrl,fullText);
   await storage.complete(s.scope,upload.uploadId,randomUUID());
   const resourceId=upload.resourceId;
   const draft={threadId:randomUUID(),messageId:randomUUID(),resourceId};
   const preparation=await chat.prepare(s.scope,draft);
   expect(await s.run(await s.attempt(preparation.taskId!),engine)).toBeUndefined();
   await chat.commit(s.scope,{...draft,attachments:[{resourceId}]});
   expect(await chat.read(s.scope,draft)).toMatchObject({text:text.slice(0,50_000),totalChars:text.length,truncated:true});
   expect((await root.query('SELECT content_text FROM chat_attachment_contents WHERE user_id=$1 AND resource_id=$2',[s.scope.userId,resourceId])).rows[0].content_text).toBe(text);
   expect(await usedSpace()).toBe(baseline+fullText.length);
   expect((await assets.listContentAssets(s.scope)).items).toHaveLength(0);
   expect((await recall()).results).toEqual([]);

   const asset=await assets.createContentAsset(s.scope,{title:'Observations',assetKind:'file',sourceKind:'home_upload',parts:{raw:''},resourceRefs:[{resourceId,usage:'original'}]},randomUUID());
   const selector={type:'content_asset' as const,id:asset.contentAssetId,userId:s.scope.userId};
   expect(await kbSourceProgress(s.apiPool,config,selector)).toMatchObject({state:'awaiting_source'});
   const {rows:[parse]}=await root.query<{id:string}>("SELECT id FROM tasks WHERE user_id=$1 AND kind='content-asset.extract-original'",[s.scope.userId]);
   expect(await s.run(await s.attempt(parse!.id),engine)).toBeUndefined();
   const saved=await assets.getContentAsset(s.scope,asset.contentAssetId);
   expect(saved.parts.raw?.contentMarkdown).toBe(text);
   expect((await assets.readForChat(s.scope,asset.contentAssetId)).text).toBe(text.slice(0,50_000));
   expect(await kbSourceProgress(s.apiPool,config,selector)).toMatchObject({state:'awaiting_index'});
   const {rows:[build]}=await root.query<{task_id:string}>(`SELECT task_id FROM kb_content_asset_hybrid_builds WHERE source_id=$1 AND source_revision=$2`,[asset.contentAssetId,saved.parts.raw!.partRevisionId]);
   expect(await s.run(await s.attempt(build!.task_id),engine)).toBeUndefined();
   expect(await kbSourceProgress(s.apiPool,config,selector,{verifyBody:true})).toMatchObject({state:'published',canonical:'valid'});
   await vi.waitFor(async()=>expect((await recall()).results).toEqual(expect.arrayContaining([expect.objectContaining({
    documentKey:asset.contentAssetId,content:expect.stringContaining(marker),sourceStart:expect.any(Number),
   })])),{timeout:5000});
   const otherUser=await insertFixtureUser(root),sessionId=randomUUID();
   await insertFixtureSession(root,otherUser,sessionId);
   expect((await rag.query({userId:otherUser,sessionId,traceId:randomUUID()},{sourceType:'content_asset',mode:'keyword',query:marker})).results).toEqual([]);
   expect((await root.query("SELECT 1 FROM tasks WHERE user_id=$1 AND kind='content-asset.initial-outline'",[s.scope.userId])).rowCount).toBe(0);
   expect(await usedSpace()).toBe(baseline+fullText.length);
   expect(postCount).toBe(0);
   await transaction(s.workerPool,tx=>releaseThreadAttachments(tx,s.scope.userId,draft.threadId));
   expect((await assets.getContentAsset(s.scope,asset.contentAssetId)).parts.raw?.contentMarkdown).toBe(text);
   expect(await usedSpace()).toBe(baseline+fullText.length);
   await assets.deleteContentAsset(s.scope,asset.contentAssetId,saved.etag,randomUUID());
   expect((await recall()).results).toEqual([]);
  } finally {
   await rag.close();await indexJobs.close();await chatJobs.close();await fileJobs.close();await s.close();
  }
 },60_000);
 it('Manticore or legacy parsing wakes a submitted Agent turn once, even across logout and a draining Pod',async()=>{
  const s=await setup('async','success',false,true,{
   PROCESSING_NODE_DOCUMENT_ACK_ENABLED:'true',PROCESSING_NODE_DOCUMENT_ACK_REGION_ID:'cn-beijing',
   PROCESSING_NODE_DOCUMENT_ACK_CLUSTER_ID:'c'+randomUUID().replaceAll('-',''),
   PROCESSING_NODE_DOCUMENT_ACK_POOL_ID:'np'+randomUUID().replaceAll('-',''),
   PROCESSING_NODE_DOCUMENT_ACK_ENDPOINTS:'http://chat-parser-primary.fixture.svc:8000,http://chat-parser-secondary.fixture.svc:8000',
  },true);
  const config=mockOssUploadConfig(s.apiConfig),workerConfig=mockOssUploadConfig(s.workerConfig);
  const claims=new ResourceClaims(config,s.uploads),storage=new StorageService(s.apiPool,config,s.storage,s.uploads);
  const chat=new ChatAttachments(s.apiPool,claims,storage,config,new BillingService(s.apiPool,config));
  const turns=new ChatAgentTurns(s.apiPool,chat);
  const files=new AssetFileExtractionJobs(s.workerPool,workerConfig,s.storage,new ContentAssetService(s.workerPool,'',workerConfig));
  const legacy=new ChatAttachmentJobs(s.workerPool,workerConfig,s.storage);
  const engine=createTestTaskEngine(s.workerPool,120_000,{fileExtraction:files,chatAttachments:legacy,
    agentReply:new AgentReplyJobs(s.workerPool,'http://127.0.0.1:44155')});
  const originalFetch=globalThis.fetch;
  let dispatches=0,modelCalls=0;
  let completedDispatch='';
  const threadId=randomUUID(),runId=randomUUID(),prompt='Find the two original observations';
  const headers=fixtureScopeHeaders(s.bearer);
  const upload=async(name:string,text:string)=>{
    const bytes=Buffer.from(text),item=await storage.createUpload(s.scope,{fileName:name,mimeType:'text/plain',sizeBytes:BigInt(bytes.length)},randomUUID());
    await s.storage.uploadPart(item.uploadUrl,bytes);
    await storage.complete(s.scope,item.uploadId,randomUUID());
    return item.resourceId;
  };
  const post=(route:string,payload:object,extra={})=>s.api.inject({method:'POST',url:'/internal/v1/chat/'+route,headers:{...headers,...extra},payload});
  let routing:{mockRestore():void}|undefined;
  try {
    const first=await upload('first.txt','The first observation is Zirconium.\n');
    const second=await upload('second.txt','The second observation is Cobalt.\n');
    const input={threadId,runId,prompt,attachments:[{resourceId:first},{resourceId:second}]};
    const admitted=await turns.submit(s.scope,input);
    expect(admitted.state).toBe('preparing');
    expect(await turns.submit(s.scope,input)).toEqual(admitted);
    await expect(turns.submit(s.scope,{...input,prompt:'different'})).rejects.toMatchObject({code:'CHAT_AGENT_TURN_CONFLICT'});
    const dependencies=admitted.attachments.map(item=>item.taskId!);
    expect(new Set(dependencies).size).toBe(2);
    const kinds=(await root.query('SELECT DISTINCT kind FROM tasks WHERE id=ANY($1::uuid[])',[dependencies])).rows;
    expect(kinds).toEqual([{kind:workerConfig.manticore?'file-document.parse':'chat.prepare-attachment'}]);
    const outbox=()=>root.query("SELECT 1 FROM task_outbox WHERE task_id=$1 AND status='pending'",[runId]);
    expect((await outbox()).rowCount).toBe(0);
    expect(await engine.claim(runId,randomUUID(),'generation')).toBeNull();
    const active=await s.api.inject({url:'/api/v1/chat/conversations',headers});
    expect(active.json().data.items).toMatchObject([{conversationId:threadId,pendingRunId:runId}]);
    expect(await s.run(await s.attempt(dependencies[0]!),engine)).toBeUndefined();
    expect(await s.task(dependencies[0]!)).toMatchObject({state:'succeeded'});
    expect((await outbox()).rowCount).toBe(0);
    expect(await engine.claim(runId,randomUUID(),'generation')).toBeNull();
    expect(await s.run(await s.attempt(dependencies[1]!),engine)).toBeUndefined();
    expect(await s.task(dependencies[1]!)).toMatchObject({state:'succeeded'});
    expect((await outbox()).rowCount).toBe(1);
    // The existing scheduler also repairs a lost parent wakeup, without a client.
    await root.query("UPDATE task_outbox SET status='superseded' WHERE task_id=$1",[runId]);
    const schedulerPool=poolFor(loadConfig('scheduler',{APP_ENV:'test',DATABASE_URL:process.env.TEST_DATABASE_SCHEDULER_URL,
      REDIS_CACHE_URL:s.workerConfig.redisCacheUrl,REDIS_QUEUE_URL:s.workerConfig.redisQueueUrl}));
    try {await createTaskScheduler(schedulerPool,{publish:async()=>undefined}).recover();}
    finally {await schedulerPool.end();}
    expect((await outbox()).rowCount).toBe(1);

    await root.query("UPDATE user_sessions SET revoked_at=now(),access_expires_at=now()-interval '1 minute' WHERE id=$1",[s.scope.sessionId]);
    routing=vi.spyOn(globalThis,'fetch').mockImplementation(async(request,init)=>{
      const wire=new Request(request,init);
      if(new URL(wire.url).pathname!=='/api/chat/agent-turns/dispatch')return originalFetch(wire);
      dispatches++;
      const body=await wire.json() as {runId:string;memory:{thread:string};messages:Array<{id:string;parts:Array<{text:string}>;metadata:typeof input}>};
      expect(body.runId).toBe(runId);
      expect(body.memory.thread).toBe(threadId);
      expect(body.messages[0]!.id).toBe(runId);
      expect(body.messages[0]!.parts[0]!.text).toBe(prompt);
      expect(body.messages[0]!.metadata.attachments).toEqual(input.attachments);
      if(dispatches===1)return Response.json({error:{code:'AGENT_DRAINING'}},{status:503});
      const dispatchId=wire.headers.get('x-huahuo-chat-dispatch')!;
      const claim={threadId,runId,dispatchId,request:{prompt,attachments:input.attachments}};
      const claims=await Promise.all([post('agent-turns/claim',claim),post('agent-turns/claim',claim)]);
      expect(claims.map(response=>response.statusCode).sort()).toEqual([200,409]);
      completedDispatch=dispatchId;
      const capability={'x-huahuo-chat-run-id':runId,'x-huahuo-chat-execution':dispatchId};
      const read={threadId,messageId:runId,resourceId:first};
      expect((await post('attachments/read',read)).statusCode).toBe(401);
      expect((await post('attachments/read',read,{...capability,'x-huahuo-chat-execution':randomUUID()})).statusCode).toBe(401);
      // The Agent re-reads committed attachments using the exact dispatch. It may
      // not create another run or access another thread with this capability.
      const refs={action:'commit',threadId,messageId:runId,attachments:input.attachments};
      expect((await post('attachments/refs',refs,capability)).statusCode).toBe(200);
      expect((await post('attachments/read',{...read,threadId:randomUUID()},capability)).statusCode).toBe(401);
      expect((await post('agent-turns/submit',input,capability)).statusCode).toBe(401);
      const material=await post('attachments/read',read,capability);
      expect(material.statusCode,material.body).toBe(200);
      expect(material.json().data.text).toContain('Zirconium');
      modelCalls++;
      return new Response('data: {"type":"text-delta","payload":{"text":"Zirconium and Cobalt"}}\n\n'+
        'data: {"type":"finish","payload":{"stepResult":{"reason":"stop"}}}\n\ndata: [DONE]\n\n',
        {headers:{'content-type':'text/event-stream'}});
    });
    await engine.execute(await s.attempt(runId));
    expect(await s.task(runId)).toMatchObject({state:'retry_scheduled',external_state:'none'});
    await root.query('UPDATE tasks SET available_at=now() WHERE id=$1',[runId]);
    await engine.execute(await s.attempt(runId));
    expect(await s.task(runId)).toMatchObject({state:'succeeded',external_state:'none'});
    expect(modelCalls).toBe(1);
    expect(dispatches).toBe(2);
    expect((await post('attachments/read',{threadId,messageId:runId,resourceId:first},
      {'x-huahuo-chat-run-id':runId,'x-huahuo-chat-execution':completedDispatch})).statusCode).toBe(401);
    expect(await engine.claim(runId,randomUUID(),'generation')).toBeNull();
    expect((await root.query('SELECT agent_inflight FROM chat_conversations WHERE id=$1',[threadId])).rows[0].agent_inflight).toBeNull();
    await root.query("UPDATE user_sessions SET revoked_at=NULL,access_expires_at=now()+interval '15 minutes' WHERE id=$1",[s.scope.sessionId]);
    expect(await turns.submit(s.scope,input)).toMatchObject({state:'succeeded',runId});
    expect((await post('agent-turns/claim',{threadId,runId})).statusCode).toBe(409);
    expect((await root.query('SELECT count(*)::int AS count FROM tasks WHERE user_id=$1 AND kind=$2',[s.scope.userId,kinds[0].kind])).rows[0].count).toBe(2);
    // Reusing either finished document needs no additional parser task.
    const next=await turns.submit(s.scope,{...input,runId:randomUUID()});
    expect(next.state).toBe('queued');
    expect(await turns.cancel(s.scope,{threadId,runId:next.runId})).toEqual({cancelled:true,finished:true});
    expect(await engine.claim(next.runId,randomUUID(),'generation')).toBeNull();
  }finally{
    routing?.mockRestore();
    await files.close();await legacy.close();await s.close();
  }
 },20_000);

 it.runIf(Boolean(process.env.TEST_MANTICORE_URL))('Manticore shares one immutable document across chat and file assets and reads by intent',async()=>{
  const s=await setup('async','success',Boolean(process.env.TEST_MILVUS_ADDRESS),true,{
   PROCESSING_NODE_DOCUMENT_ACK_ENABLED:'true',PROCESSING_NODE_DOCUMENT_ACK_REGION_ID:'cn-beijing',
   PROCESSING_NODE_DOCUMENT_ACK_CLUSTER_ID:'c'+randomUUID().replaceAll('-',''),
   PROCESSING_NODE_DOCUMENT_ACK_POOL_ID:'np'+randomUUID().replaceAll('-',''),
   PROCESSING_NODE_DOCUMENT_ACK_ENDPOINTS:'http://chat-parser-primary.fixture.svc:8000,http://chat-parser-secondary.fixture.svc:8000',
  },true);
  const config=mockOssUploadConfig(s.apiConfig),workerConfig=mockOssUploadConfig(s.workerConfig);
  config.kb.contentAssetEnabled=workerConfig.kb.contentAssetEnabled=true;
  const claims=new ResourceClaims(config,s.uploads),storage=new StorageService(s.apiPool,config,s.storage,s.uploads);
  const chat=new ChatAttachments(s.apiPool,claims,storage,config,new BillingService(s.apiPool,config));
  const memory=mockKnowledgeIndex();
  const rag=new RagQueryService(s.apiPool,config,{index:snapshot=>process.env.TEST_MILVUS_ADDRESS?knowledgeIndex(config,snapshot,undefined,s.apiPool):memory});
  const assets=new ContentAssetService(s.apiPool,config.appTokenSecret!,config,rag,claims);
  const fileJobs=new AssetFileExtractionJobs(s.workerPool,workerConfig,s.storage,new ContentAssetService(s.workerPool,'',workerConfig));
  const engine=createTestTaskEngine(s.workerPool,120_000,{fileExtraction:fileJobs,storage:new StorageJobs(s.workerPool,s.storage,workerConfig)});
  const marker='ZirconiumAnchor89173';
  const text='# 初步观察\n'+('记录原始观察结果，明确责任和目标。\n\n'.repeat(3100))+'# 尾部发现\n'+marker+' 是最后一项观察。😀';
  const fullText=Buffer.from(text,'utf8');
  const headers=fixtureScopeHeaders(s.bearer);
  const recall=()=>rag.query(s.scope,{sourceType:'content_asset',mode:'keyword',query:marker,filters:{assetKinds:['file']}});
  const upload=async(fileName:string,body:Buffer)=>{
   const item=await storage.createUpload(s.scope,{fileName,mimeType:'text/plain',sizeBytes:BigInt(body.length)},randomUUID());
   await s.storage.uploadPart(item.uploadUrl,body);
   await storage.complete(s.scope,item.uploadId,randomUUID());
   return item.resourceId;
  };
  try {
   const resourceId=await upload('observations.txt',fullText);
   const draft={threadId:randomUUID(),messageId:randomUUID(),resourceId};
   const preparation=await chat.prepare(s.scope,draft);
   expect(preparation.state).toBe('processing');
   expect(await s.run(await s.attempt(preparation.taskId!),engine)).toBeUndefined();
   await chat.commit(s.scope,{...draft,attachments:[{resourceId}]});
   const document=(await root.query(`SELECT d.*,c.content_text FROM file_documents d JOIN chat_attachment_contents c
     ON c.file_document_id=d.id WHERE d.user_id=$1 AND d.resource_id=$2`,[s.scope.userId,resourceId])).rows[0];
   expect(document.content_text).toBeNull();
   expect(document.char_count).toBe(Array.from(text).length);
   expect(document.summary_markdown).toContain('尾部发现');
   expect(document.summary_markdown).toContain('['+text.indexOf('# 尾部发现')+', '+text.length+')');
   expect((await recall()).results).toEqual([]);
   const read=async(selection:Record<string,unknown>)=>{
    const response=await s.api.inject({method:'POST',url:'/internal/v1/chat/attachments/read',headers,payload:{...draft,...selection}});
    expect(response.statusCode,response.body).toBe(200);return response.json().data;
   };
   expect(await read({})).toMatchObject({mode:'summary',text:document.summary_markdown,documentId:document.id,documentVersion:document.content_sha256,offsetUnit:'utf16'});
   let complete='',offset:number|null=0;
   while(offset!==null){
    const page=await read({mode:'full',startOffset:offset,documentVersion:document.content_sha256});
    expect(page.startOffset).toBe(offset);
    expect(page.text).toBe(text.slice(offset,page.endOffset));
    complete+=page.text;
    offset=page.nextOffset;
   }
   expect(complete).toBe(text);
   const start=text.indexOf(marker)-9,end=text.length;
   expect(await read({mode:'range',startOffset:start,endOffset:end})).toMatchObject({text:text.slice(start,end),startOffset:start,endOffset:end});
   const searched=await read({mode:'search',query:marker});
   expect(searched.matches).toHaveLength(1);
   expect(searched.matches[0].text).toBe(text.slice(searched.matches[0].startOffset,searched.matches[0].endOffset));
   expect(searched.matches[0].text).toContain(marker);
   const forbidden=await s.api.inject({method:'POST',url:'/internal/v1/chat/attachments/read',headers,
    payload:{...draft,messageId:randomUUID(),mode:'search',query:marker}});
   expect(forbidden.statusCode).toBe(404);

   // Importing a previously read attachment as an asset reuses its parse, summary and chunks.
   const asset=await assets.createContentAsset(s.scope,{title:'Observations',assetKind:'file',sourceKind:'ai_chat',
    parts:{raw:''},resourceRefs:[{resourceId,usage:'original'}]},randomUUID());
   const raw=(await root.query("SELECT content_markdown,file_document_id FROM content_asset_parts WHERE content_asset_id=$1 AND part='raw'",[asset.contentAssetId])).rows[0];
   expect(raw).toEqual({content_markdown:'',file_document_id:document.id});
   expect(asset.parts.raw?.contentMarkdown).toBe(text);
   const versionTasks=()=>root.query("SELECT id FROM tasks WHERE user_id=$1 AND kind='file-document.parse'",[s.scope.userId]);
   expect((await versionTasks()).rows).toEqual([{id:preparation.taskId}]);
   const selector={type:'content_asset' as const,id:asset.contentAssetId,userId:s.scope.userId};
   expect(await kbSourceProgress(s.apiPool,config,selector,{verifyBody:true})).toMatchObject({state:'published',canonical:'valid'});
   const assetResponse=await s.api.inject({method:'POST',url:'/internal/v1/content-assets/read',headers,
    payload:{contentAssetId:asset.contentAssetId,mode:'search',query:marker}});
   expect(assetResponse.statusCode,assetResponse.body).toBe(200);
   expect(assetResponse.json().data).toMatchObject({documentId:document.id,matches:searched.matches});
   expect((await recall()).results[0]).toMatchObject({documentKey:asset.contentAssetId,content:expect.stringContaining(marker)});
   expect((await assets.listContentAssets(s.scope,undefined,['file'],undefined,undefined,marker)).items).toHaveLength(1);
   const otherUser=await insertFixtureUser(root),sessionId=randomUUID(),otherToken=await insertFixtureSession(root,otherUser,sessionId);
   expect((await s.api.inject({method:'POST',url:'/internal/v1/chat/attachments/read',headers:fixtureScopeHeaders(otherToken),
    payload:{...draft,mode:'full'}})).statusCode).toBe(404);
   expect((await rag.query({userId:otherUser,sessionId,traceId:randomUUID()},{query:marker,mode:'keyword',filters:{assetKinds:['file']}})).results).toEqual([]);
   await transaction(s.workerPool,tx=>releaseThreadAttachments(tx,s.scope.userId,draft.threadId));
   expect((await assets.getContentAsset(s.scope,asset.contentAssetId)).parts.raw?.contentMarkdown).toBe(text);
   await assets.deleteContentAsset(s.scope,asset.contentAssetId,asset.etag,randomUUID());
   expect((await recall()).results).toEqual([]);

   // Both entry points arriving before parsing share the pending task too.
   // Short by code points, but more than 20,000 UTF-16 units and 64 indexed slices.
   const shortText='# 合同\n付款条件：验收合格。\n' +
    Array.from({length:70},(_,n)=>'\n## 条款 '+(n+1)+'\n'+ '😀'.repeat(150)+'\n').join('');
   const shortResource=await upload('agreement.txt',Buffer.from(shortText));
   const draft2={threadId:randomUUID(),messageId:randomUUID(),resourceId:shortResource};
   const [file,pending]=await Promise.all([
    assets.createContentAsset(s.scope,{sourceKind:'home_upload',title:'合同',assetKind:'file',parts:{raw:''},resourceRefs:[{resourceId:shortResource,usage:'original'}]},randomUUID()),
    chat.prepare(s.scope,draft2),
   ]);
   expect((await versionTasks()).rows).toHaveLength(2);
   expect(await s.run(await s.attempt(pending.taskId!),engine)).toBeUndefined();
   await chat.commit(s.scope,{...draft2,attachments:[{resourceId:shortResource}]});
   expect(await chat.read(s.scope,{...draft2,mode:'full'})).toMatchObject({
    text:shortText,startOffset:0,endOffset:shortText.length,nextOffset:null,truncated:false,
   });
   const saved=await assets.getContentAsset(s.scope,file.contentAssetId);
   expect(saved.contentStatus).toBe('ready');
   expect(saved.parts.raw?.contentMarkdown).toBe(shortText);
   expect((await assets.readForChat(s.scope,file.contentAssetId,{mode:'full'})).text).toBe(shortText);
   expect((await versionTasks()).rows).toHaveLength(2);
   expect(postCount).toBe(0);
  }finally{await rag.close();await fileJobs.close();await s.close();}
 },90_000);
 it('filters graph endpoints before pagination and deduplicates mutual choices',async()=>{
  const s=await setup('async','success',false,false,{ASSET_GRAPH_ENABLED:'true'});
  const assets=new ContentAssetService(s.apiPool,s.apiConfig.appTokenSecret!,s.apiConfig);
  const headers=fixtureScopeHeaders(s.bearer);
  try {
   const create=(title:string,kind:'creative'|'file'='creative')=>assets.createContentAsset(s.scope,{sourceKind:'home_upload',assetKind:kind,title,parts:{raw:title}},randomUUID());
   const center=await create('中心');
   const neighbors=[];
   for(let n=0;n<23;n++)neighbors.push(await create('关联 '+n));
   const ids=neighbors.map(row=>row.contentAssetId);
   await root.query("INSERT INTO asset_graph_recommendations(user_id,src,dst) SELECT $1,unnest($2::uuid[]),$3",[s.scope.userId,ids,center.contentAssetId]);
   await root.query("INSERT INTO asset_graph_recommendations(user_id,src,dst) VALUES($1,$2,$3)",[s.scope.userId,center.contentAssetId,ids[0]]);
   await root.query("UPDATE asset_graph_recommendations SET display_priority=1 WHERE user_id=$1 AND src=$2 AND dst=$3",[s.scope.userId,ids[0],center.contentAssetId]);
   const fileWithoutOriginal=await create('File without recognized extension','file');
   const excluded:string[]=[fileWithoutOriginal.contentAssetId];
   await root.query("INSERT INTO asset_graph_recommendations(user_id,src,dst) VALUES($1,$2,$3)",[s.scope.userId,fileWithoutOriginal.contentAssetId,center.contentAssetId]);
   expect((await s.api.inject({url:'/api/v1/asset-graph?focusAssetId='+fileWithoutOriginal.contentAssetId,headers})).statusCode).toBe(404);
   for(const ext of ['pdf','DOCX','xlsx','pptx','md','TXT','csv','html','HTM']){
    const asset=await create('导入 '+ext,'file'),resource=randomUUID();
    excluded.push(asset.contentAssetId);
    await root.query("INSERT INTO resources(resource_id,user_id,file_name,mime_type,size_bytes,object_key,object_version,storage_driver,status) VALUES($1,$2,$3,'application/octet-stream',1,$1,'fixture','local','ready')",
     [resource,s.scope.userId,'source.'+ext]);
    await root.query("INSERT INTO content_asset_resource_refs(content_asset_id,resource_id,ref_order,usage) VALUES($1,$2,0,'original')",[asset.contentAssetId,resource]);
    await root.query("INSERT INTO asset_graph_recommendations(user_id,src,dst) VALUES($1,$2,$3)",[s.scope.userId,asset.contentAssetId,center.contentAssetId]);
    const focus=await s.api.inject({url:'/api/v1/asset-graph?focusAssetId='+asset.contentAssetId,headers});
    expect(focus.statusCode).toBe(404);
   }
   const alienUser=await insertFixtureUser(root),alien=randomUUID();
   await root.query("INSERT INTO content_assets(content_asset_id,user_id,title,content_asset_revision_id,etag) VALUES($1,$2,'foreign',$1,'fixture')",[alien,alienUser]);
   await root.query("INSERT INTO asset_graph_recommendations(user_id,src,dst) VALUES($1,$2,$3)",[s.scope.userId,alien,center.contentAssetId]);
   const overview=await s.api.inject({url:'/api/v1/asset-graph',headers});
   expect(overview.statusCode,overview.body).toBe(200);
   const topology=overview.json().data;
   expect(topology.nodes).toHaveLength(24);
   expect(topology).not.toHaveProperty('relatedAssetCount');
   expect(topology.edges).toHaveLength(23);
   expect(topology.edges[0]).toEqual({sourceId:[center.contentAssetId,ids[0]].sort()[0],targetId:[center.contentAssetId,ids[0]].sort()[1],displayPriority:3});
   expect(topology).not.toHaveProperty('snapshotVersion');
   expect(topology.nodes.every((n:{assetId:string})=>!excluded.includes(n.assetId)&&n.assetId!==alien)).toBe(true);
   const url='/api/v1/asset-graph?focusAssetId='+center.contentAssetId;
   const first=await s.api.inject({url,headers});
   expect(first.statusCode,first.body).toBe(200);
   expect(first.json().data.nodes).toHaveLength(21);
   expect(first.json().data.relatedAssetCount).toBe(23);
   expect(first.json().data.edges).toHaveLength(20);
   expect(first.json().data.edges[0]).toEqual(topology.edges[0]);
   const cursor=first.json().data.nextCursor;
   const other=await create('不相关的更新');
   await assets.updateContentAsset(s.scope,other.contentAssetId,{title:'改名'},other.etag,randomUUID());
   const second=await s.api.inject({url:url+'&cursor='+cursor,headers});
   expect(second.statusCode,second.body).toBe(200);
   expect(second.json().data.nodes).toHaveLength(4);
   expect(second.json().data).not.toHaveProperty('relatedAssetCount');
   const all=[...first.json().data.nodes.slice(1),...second.json().data.nodes.slice(1)].map((n:{assetId:string})=>n.assetId);
   expect(new Set(all)).toEqual(new Set(ids));
   expect((await s.api.inject({url:'/api/v1/asset-graph?focusAssetId='+ids[0]+'&cursor='+cursor,headers})).statusCode).toBe(400);
   const alienBearer=await insertFixtureSession(root,alienUser,randomUUID());
   expect((await s.api.inject({url:url+'&cursor='+cursor,headers:fixtureScopeHeaders(alienBearer)})).statusCode).toBe(400);
   await root.query("UPDATE content_assets SET state='deleted' WHERE content_asset_id=$1",[ids[0]]);
   const refreshed=(await s.api.inject({url:'/api/v1/asset-graph',headers})).json().data;
   expect(refreshed.nodes.some((n:{assetId:string})=>n.assetId===ids[0])).toBe(false);
   expect(refreshed.edges).toHaveLength(22);
   expect((await s.api.inject({url,headers})).json().data.relatedAssetCount).toBe(22);
   // The deep direction survives when its direct reverse is withdrawn. It never consumes a direct slot.
   await root.query("UPDATE content_assets SET state='active' WHERE content_asset_id=$1",[ids[0]]);
   await root.query("DELETE FROM asset_graph_recommendations WHERE user_id=$1 AND src=$2 AND dst=$3",[s.scope.userId,center.contentAssetId,ids[0]]);
   await root.query("UPDATE asset_graph_recommendations SET display_priority=1 WHERE user_id=$1 AND src=ANY($2::uuid[]) AND dst=$3",[s.scope.userId,ids.slice(1,3),center.contentAssetId]);
   const isolated=await create('第二个孤立资产');
   await root.query("INSERT INTO asset_graph_recommendations(user_id,src,dst,display_priority) VALUES($1,$2,$3,1)",[s.scope.userId,other.contentAssetId,isolated.contentAssetId]);
   const overviewSplit=(await s.api.inject({url:'/api/v1/asset-graph',headers})).json().data;
   expect(overviewSplit.edges.filter((edge:{displayPriority:number})=>edge.displayPriority===1)).toEqual([{
    sourceId:[other.contentAssetId,isolated.contentAssetId].sort()[0],targetId:[other.contentAssetId,isolated.contentAssetId].sort()[1],displayPriority:1,
   }]);
   const focusSplit=(await s.api.inject({url,headers})).json().data;
   expect(focusSplit.edges.filter((edge:{displayPriority:number})=>edge.displayPriority===1)).toHaveLength(2);
   expect(focusSplit.edges).toHaveLength(20);
   expect(focusSplit.relatedAssetCount).toBe(23);
   expect(focusSplit.hasMore).toBe(true);
   const later=(await s.api.inject({url:url+'&cursor='+focusSplit.nextCursor,headers})).json().data;
   expect(later.edges).toHaveLength(2);
   expect(later.edges.every((edge:{displayPriority:number})=>edge.displayPriority===2)).toBe(true);
   expect(later.hasMore).toBe(false);
  } finally {await s.close();}
 },30_000);
 it('keeps the graph window bounded with ten thousand assets and a popular node',async()=>{
  const s=await setup('async','success',false,false,{ASSET_GRAPH_ENABLED:'true'});
  const user=s.scope.userId,hub=randomUUID(),headers=fixtureScopeHeaders(s.bearer);
  try {
   await root.query("INSERT INTO content_assets(content_asset_id,user_id,title,content_asset_revision_id,etag,created_at) VALUES($1,$2,'Popular note',$1,'fixture',now()-interval '1 hour')",[hub,user]);
   await root.query("INSERT INTO content_assets(content_asset_id,user_id,title,content_asset_revision_id,etag) SELECT id,$1,'Note '||n,id,'fixture' FROM (SELECT gen_random_uuid() id,n FROM generate_series(1,9999) n) notes",[user]);
   await root.query("INSERT INTO asset_graph_recommendations(user_id,src,dst) SELECT user_id,content_asset_id,$2 FROM content_assets WHERE user_id=$1 AND content_asset_id<>$2 ORDER BY content_asset_id LIMIT 5000",[user,hub]);
   // Recent document imports must not consume the overview or neighbor budget.
   await root.query([
    "WITH files AS MATERIALIZED (SELECT gen_random_uuid() AS asset,gen_random_uuid() AS resource FROM generate_series(1,110)),",
    "assets AS (INSERT INTO content_assets(content_asset_id,user_id,title,content_asset_revision_id,etag,asset_kind,created_at)",
    " SELECT asset,$1,'Excluded PDF',asset,'fixture','file',now()+interval '1 minute' FROM files RETURNING content_asset_id),",
    "resources_added AS (INSERT INTO resources(resource_id,user_id,file_name,mime_type,size_bytes,object_key,object_version,storage_driver,status)",
    " SELECT resource,$1,'source.pdf','application/pdf',1,resource,'fixture','local','ready' FROM files RETURNING resource_id)",
    "INSERT INTO content_asset_resource_refs(content_asset_id,resource_id,ref_order,usage)",
    "SELECT asset,resource,0,'original' FROM files",
   ].join(' '),[user]);
   await root.query('ANALYZE content_assets,asset_graph_recommendations,content_asset_resource_refs');
   const p95=(values:number[])=>values.sort((a,b)=>a-b)[Math.ceil(values.length*.95)-1]!;
   const overviewMs:number[]=[],focusMs:number[]=[];
   for(let n=0;n<12;n++){
    const started=performance.now();
    const overview=await s.api.inject({url:'/api/v1/asset-graph',headers});
    overviewMs.push(performance.now()-started);
    expect(overview.statusCode,overview.body).toBe(200);
    const graph=overview.json().data;
    expect(graph.nodes).toHaveLength(100);
    expect(graph.nodes.every((node:{kind:string})=>node.kind==='creative')).toBe(true);
    expect(graph.edges.length).toBeLessThanOrEqual(200);
    const focusStart=performance.now();
    const focus=await s.api.inject({url:'/api/v1/asset-graph?focusAssetId='+hub,headers});
    focusMs.push(performance.now()-focusStart);
    expect(focus.statusCode,focus.body).toBe(200);
    expect(focus.json().data).toMatchObject({hasMore:true,edgesTruncated:true});
    expect(focus.json().data.nodes).toHaveLength(21);
    expect(focus.json().data.relatedAssetCount).toBe(5000);
    expect(focus.json().data.edges).toHaveLength(20);
   }
   console.info('Graph fixture 10,000 notes / 5,000 inbound choices, local API timing (ms)',{
    overviewFirst:Math.round(overviewMs[0]!),focusFirst:Math.round(focusMs[0]!),
    overviewWarmP95:Math.round(p95(overviewMs.slice(1))),focusWarmP95:Math.round(p95(focusMs.slice(1))),
   });
  } finally {await s.close();}
 },30_000);
 it('keeps a distinct secondary viewpoint and uses the evidence at the matching slot',async()=>{
  const s=await setup('async','success',false,false,{ASSET_GRAPH_ENABLED:'true'});
  const assets=new ContentAssetService(s.apiPool,s.apiConfig.appTokenSecret!,s.apiConfig);
  try {
   const source=randomUUID();
   const groups=[];
   for(let i=0;i<6;i++){
    const a=await assets.createContentAsset(s.scope,{sourceKind:'home_upload',assetKind:'creative',title:'Candidate '+i,parts:{raw:'evidence'}},randomUUID());
    const version=await adoptGraphOutline(assets,s.scope,a.contentAssetId,'first and second');
    const {rows:[stored]}=await root.query(`INSERT INTO asset_graph_sources
      (user_id,asset_id,source_version,part,indexed,semantics) VALUES($1,$2,$3,'outline',true,$4) RETURNING index_generation`,
      [s.scope.userId,a.contentAssetId,version,JSON.stringify([{text:'first',evidence:'first'},{text:'second',evidence:'second'}])]);
    groups.push({assetId:a.contentAssetId,version,generation:stored.index_generation,slot:1,distance:i===0?.1:.3+i/100});
   }
   const items=[{text:'primary first',evidence:'primary first evidence'},{text:'secondary',evidence:'secondary evidence'}];
   const secondary={...groups[5]!,distance:0.5};
   const candidateSource={title:'Source title',terms:['first']};
   const matches=await findGraphCandidates(s.workerPool,s.scope.userId,source,items,[groups.slice(0,5),[secondary]],candidateSource,[]);
   expect(matches.direct.map(match=>match.asset_id)).toEqual(groups.slice(0,3).map(group=>group.assetId));
   expect(matches.deep).toHaveLength(3);
   expect(matches.deep[1]).toMatchObject({asset_id:secondary.assetId,source:'secondary evidence',excerpt:'second'});
   expect(await findGraphCandidates(s.workerPool,randomUUID(),source,items,[groups,[]],candidateSource,[])).toEqual({direct:[],deep:[]});
   const stale=await findGraphCandidates(s.workerPool,s.scope.userId,source,items,[[{...groups[0]!,version:randomUUID()}]],candidateSource,[]);
   expect(stale).toEqual({direct:[],deep:[]});
  }finally{await s.close();}
 });
 it('publishes incremental graph links using PostgreSQL and an isolated Agent fixture',async()=>{
  const s=await setup('async','success',false,false,{ASSET_GRAPH_ENABLED:'true'});
  const config=mockOssUploadConfig(s.workerConfig);
  config.milvus.address='127.0.0.1:1';
  const assets=new ContentAssetService(s.apiPool,s.apiConfig.appTokenSecret!,s.apiConfig);
  const files=new AssetFileExtractionJobs(s.workerPool,config,s.storage,new ContentAssetService(s.workerPool,'',config));
  const engine=createTestTaskEngine(s.workerPool,120000,{fileExtraction:files});
  const generate=vi.fn(async(body:object):Promise<Record<string,unknown>>=>{
   if('text' in body){
    const text=String(body.text);
    return {items:text.includes('Native body')?[{text:'Native body',evidence:text}]:[]};
   }
   const candidates=(body as {candidates: {source:string;excerpt:string}[]}).candidates;
   const first=candidates.findIndex(candidate=>candidate.excerpt.includes('Native body')&&candidate.source.includes('Native body'));
   return {selected:first===-1?[]:[first],displayPriorities:first===-1?[]:[1]};
  });
  const vectorIndex=graphVectorFixture(.35);
  if (process.env.TEST_MANTICORE_URL) {
   const store=graphVectorIndex({...config,manticore:{url:process.env.TEST_MANTICORE_URL,token:process.env.TEST_MANTICORE_WRITER!}});
   let slot=0;
   Object.assign(vectorIndex,store,{embed:async(items:unknown[]) => items.map(()=>{
    const vector=Array<number>(512).fill(0);
    vector[0]=Math.sqrt(.65);
    vector[++slot]=Math.sqrt(.35);
    return vector;
   })});
  }
  const embedding=vi.spyOn(vectorIndex,'embed');
  const processor=new GraphProcessor(s.workerPool,config,generate,undefined,undefined,undefined,vectorIndex),signal=AbortSignal.timeout(65_000);
  const drain=async()=>{
   for(let step=0;step<12;step++)if(!await processor.run(signal))return;
   throw new Error('GRAPH_FIXTURE_NOT_IDLE');
  };
  const headers=fixtureScopeHeaders(s.bearer);
  const graph=async(focus?:string)=>{
   const r=await s.api.inject({method:'GET',url:'/api/v1/asset-graph'+(focus?'?focusAssetId='+focus:''),headers});
   expect(r.statusCode,r.body).toBe(200);return r.json().data;
  };
  const adopt=(id:string,text:string)=>adoptGraphOutline(assets,s.scope,id,text);
  let closeWorker:(()=>Promise<void>)|undefined;
  let failGraphAgentOnce=true;
  const model=createServer(async(req,res)=>{
   if(req.url!=='/internal/v1/asset-graph'||req.headers['x-huahuo-user-id']!==s.scope.userId||req.headers['x-huahuo-session-id']!==s.scope.sessionId){
    res.writeHead(401).end();return;
   }
   const chunks:Buffer[]=[];for await(const c of req)chunks.push(c);
   if(failGraphAgentOnce){failGraphAgentOnce=false;res.writeHead(503).end();return;}
   const answer=await generate(JSON.parse(Buffer.concat(chunks).toString()));
   res.setHeader('content-type','application/json');res.end(JSON.stringify({...answer,usage:{input:24,output:12}}));
  });
  await new Promise<void>(resolve=>model.listen(0,'127.0.0.1',resolve));
  try{
   const create=(kind:'creative'|'audio',title:string)=>assets.createContentAsset(s.scope,{sourceKind:'home_upload',assetKind:kind,title,parts:{raw:title}},randomUUID());
   const a=await create('creative','Original text outside the outline');
   const b=await create('audio','Native body audio'),c=await create('creative','随手记');
   const aOutline='Native body notes';
   expect((await graph()).nodes).toHaveLength(3);
   expect(await processor.run(signal)).toBe(false);
   const receipt=async(assetId:string)=>(await root.query(
    'SELECT graph_outcome,graph_due_at FROM content_events WHERE object_id=$1 AND graph_source IS NOT NULL ORDER BY cursor DESC LIMIT 1',[assetId])).rows[0];
   await adopt(a.contentAssetId,'Outdated discarded outline');
   const chosenRun=await adopt(a.contentAssetId,aOutline);
   const beforeProcessing=await assets.getContentAsset(s.scope,a.contentAssetId);
   await assets.updateContentAsset(s.scope,a.contentAssetId,{parts:{outline:'Manual edit while queued'}},beforeProcessing.etag,randomUUID());
   await drain();
   const graphReceipts=(await root.query(`SELECT graph_source->>'version' AS version,graph_outcome,graph_attempts,graph_due_at,
     (SELECT selected_outline_run_id FROM content_assets WHERE content_asset_id=$1) AS selected,
     (SELECT lease_until FROM asset_graph_accounts WHERE user_id=$2) AS lease_until,clock_timestamp() AS clock
     FROM content_events WHERE object_id=$1 AND graph_source IS NOT NULL ORDER BY cursor`,[a.contentAssetId,s.scope.userId])).rows;
   expect(generate.mock.calls.map(([body])=>body),JSON.stringify(graphReceipts)).toEqual([{step:'extract',text:aOutline}]);
   const afterProcessing=await assets.getContentAsset(s.scope,a.contentAssetId);
   await assets.selectOutline(s.scope,a.contentAssetId,chosenRun,afterProcessing.etag,randomUUID());
   expect(await processor.run(signal)).toBe(false);
   expect(await receipt(a.contentAssetId)).toMatchObject({graph_outcome:'empty',graph_due_at:null});
   expect((await root.query("SELECT semantics FROM asset_graph_sources WHERE user_id=$1 AND asset_id=$2 AND retire_at IS NULL",[s.scope.userId,a.contentAssetId])).rows)
    .toEqual([{semantics:[{text:'Native body',evidence:aOutline}]}]);
   const beforeEdit=await assets.getContentAsset(s.scope,a.contentAssetId);
   await assets.updateContentAsset(s.scope,a.contentAssetId,{parts:{outline:'Manually edited outline'}},beforeEdit.etag,randomUUID());
   expect(await processor.run(signal)).toBe(false);
   await adopt(b.contentAssetId,b.title);
   generate.mockResolvedValueOnce({items:[{text:'Native body',evidence:b.title}]});
   generate.mockRejectedValueOnce(new Error('FIXTURE_SELECTION_INTERRUPTED'));
   expect(await processor.run(signal)).toBe(true);
   expect(await receipt(b.contentAssetId)).toMatchObject({graph_outcome:null,graph_due_at:expect.any(Date)});
   expect((await root.query("SELECT recommendations_ready FROM asset_graph_sources WHERE user_id=$1 AND asset_id=$2",[s.scope.userId,b.contentAssetId])).rows[0])
    .toEqual({recommendations_ready:false});
   const extractions=generate.mock.calls.filter(([body])=>'text' in body).length;
   const embeddings=embedding.mock.calls.length;
   await root.query('UPDATE content_events SET graph_due_at=now() WHERE object_id=$1 AND graph_source IS NOT NULL',[b.contentAssetId]);
   await drain();
   expect(generate.mock.calls.filter(([body])=>'text' in body)).toHaveLength(extractions);
   expect(embedding).toHaveBeenCalledTimes(embeddings);
   expect(generate).toHaveBeenCalledWith({step:'select',candidates:[{source:b.title,excerpt:aOutline}]},expect.anything(),signal);
   await adopt(c.contentAssetId,c.title);
   await drain();
   expect((await graph()).edges).toHaveLength(1);
   expect((await graph(a.contentAssetId)).nodes).toHaveLength(2);
   expect((await graph(c.contentAssetId)).edges).toHaveLength(0);
   const edited=await assets.getContentAsset(s.scope,a.contentAssetId);
   await assets.updateContentAsset(s.scope,a.contentAssetId,{parts:{raw:'Native body!'}},edited.etag,randomUUID());
   expect(await processor.run(signal)).toBe(false);
   await adopt(a.contentAssetId,'Native body notes again');await drain();
   expect((await graph()).edges).toHaveLength(1);
   expect((await root.query('SELECT 1 FROM asset_graph_recommendations WHERE user_id=$1',[s.scope.userId])).rowCount).toBe(2);
   await adopt(a.contentAssetId,'Native body invalid extraction');
   const retryNow=()=>root.query('UPDATE content_events SET graph_due_at=now() WHERE object_id=$1 AND graph_due_at IS NOT NULL',[a.contentAssetId]);
   generate.mockRejectedValueOnce(new Error('TRANSIENT_MODEL_FIXTURE'));
   expect(await processor.run(signal)).toBe(true);
   for(let n=0;n<2;n++){
    await retryNow();
    generate.mockResolvedValueOnce({items:[{text:'Unverified',evidence:'Not present at all'}]});
    expect(await processor.run(signal)).toBe(true);
   }
   expect(await receipt(a.contentAssetId)).toMatchObject({graph_outcome:'failed',graph_due_at:null});
   expect(await processor.run(signal)).toBe(false);
   expect((await root.query('SELECT 1 FROM asset_graph_recommendations WHERE user_id=$1',[s.scope.userId])).rowCount).toBe(2);
   await adopt(a.contentAssetId,'随手记');await drain();
   expect((await graph()).edges).toHaveLength(1);
   expect((await root.query('SELECT src,dst FROM asset_graph_recommendations WHERE user_id=$1',[s.scope.userId])).rows)
    .toEqual([{src:b.contentAssetId,dst:a.contentAssetId}]);
   await adopt(a.contentAssetId,aOutline);await drain();
   const resource=randomUUID(),key=randomUUID();
   await s.storage.put(key,Readable.from([pdf]),'application/pdf',pdf.length);
   await root.query("INSERT INTO resources(resource_id,user_id,file_name,mime_type,size_bytes,object_key,object_version,storage_driver,storage_bucket,status) VALUES($1,$2,'source.pdf','application/pdf',100,$3,'oss-version:r1','aliyun-oss',$4,'ready')",
    [resource,s.scope.userId,key,testOssConfig.bucket]);
   const doc=await assets.createContentAsset(s.scope,{sourceKind:'home_upload',assetKind:'file',title:'PDF',parts:{raw:''},resourceRefs:[{resourceId:resource,usage:'original'}]},randomUUID());
   const job=(await root.query("SELECT id FROM tasks WHERE user_id=$1 AND kind='content-asset.extract-original'",[s.scope.userId])).rows[0];
   expect(await s.run(await s.attempt(job.id),engine)).toBeUndefined();
   expect(await processor.run(signal)).toBe(false);
   expect((await s.api.inject({url:'/api/v1/asset-graph?focusAssetId='+doc.contentAssetId,headers})).statusCode).toBe(404);
   expect((await graph()).nodes.some((n:{assetId:string})=>n.assetId===doc.contentAssetId)).toBe(false);
   const count=generate.mock.calls.length;
   await adopt(doc.contentAssetId,'Native body manual outline');
   expect(await processor.run(signal)).toBe(false);
   expect(await receipt(doc.contentAssetId)).toBeUndefined();
   expect(generate).toHaveBeenCalledTimes(count);
   const address=model.address();if(!address||typeof address==='string')throw new Error('TEST_LISTENER');
   config.agentBaseUrl='http://127.0.0.1:'+address.port;
   const d=await create('creative','Native body queue');await adopt(d.contentAssetId,d.title);
   const day = Math.floor(Date.now() / 86_400_000);
   const legacyCounter = config.queuePrefix+':{asset-graph-budget}:'+day;
   await redis.set(legacyCounter, '1000000000', 'EX', 60);
   const {rows: [session]} = await root.query('SELECT access_expires_at,expires_at,revoked_at FROM user_sessions WHERE id=$1', [s.scope.sessionId]);
   await root.query("UPDATE user_sessions SET access_expires_at=now()-interval '1 second',expires_at=now()-interval '1 second',revoked_at=now() WHERE id=$1", [s.scope.sessionId]);
   try {
    closeWorker=startGraphWorker(s.workerPool,config,s.api.log,undefined,undefined,vectorIndex)?.close;
    await vi.waitFor(async()=>{
     expect((await receipt(d.contentAssetId))?.graph_outcome).toBe('completed');
    },{interval:100,timeout:25000});
   } finally {
    await root.query('UPDATE user_sessions SET access_expires_at=$2,expires_at=$3,revoked_at=$4 WHERE id=$1', [s.scope.sessionId,session.access_expires_at,session.expires_at,session.revoked_at]);
   }
   expect((await graph(d.contentAssetId)).edges).toHaveLength(1);
   expect(await redis.get(legacyCounter)).toBe('1000000000');
   const snapshot=await graph();
   expect(snapshot.nodes).toHaveLength(4);
   // The fixture reviewer selects deep-only relationships. The overview
   // exposes a deep edge only when both endpoints are still uncovered.
   expect(snapshot.edges).toHaveLength(1);
   expect(snapshot.edges[0]).toMatchObject({displayPriority:1});
   expect((await root.query(`SELECT least(src,dst),greatest(src,dst)
     FROM asset_graph_recommendations WHERE user_id=$1 GROUP BY 1,2`,[s.scope.userId])).rowCount).toBe(2);
   if(process.env.TEST_GRAPH_EXPORT==='1'){
    await writeFile('.local/asset-graph-window.json',JSON.stringify(snapshot));
    await writeFile('.local/asset-graph-focus.json',JSON.stringify(await graph(a.contentAssetId)));
   }
   const {rows:[live]}=await root.query(`SELECT index_generation,source_version FROM asset_graph_sources
    WHERE user_id=$1 AND asset_id=$2 AND retire_at IS NULL`,[s.scope.userId,d.contentAssetId]);
   const deletedGeneration={userId:s.scope.userId,assetId:d.contentAssetId,version:live.source_version,generation:live.index_generation};
   expect((await vectorIndex.read(deletedGeneration,1,signal)).vectors).toHaveLength(1);
   const removed=await assets.getContentAsset(s.scope,d.contentAssetId);
   await assets.deleteContentAsset(s.scope,d.contentAssetId,removed.etag,randomUUID());
   expect((await graph()).nodes.some((node:{assetId:string})=>node.assetId===d.contentAssetId)).toBe(false);
   await root.query(`UPDATE asset_graph_sources SET retire_at=now() WHERE index_generation=$1 AND retire_at IS NOT NULL`,[deletedGeneration.generation]);
   await processor.cleanup(signal);
   expect((await vectorIndex.read(deletedGeneration,1,signal)).vectors).toEqual([]);
  }finally{await closeWorker?.();await new Promise<void>(resolve=>model.close(()=>resolve()));await files.close();await s.close();}
 },75_000);
 it.runIf(process.env.TEST_MILVUS_MODE==='local')('indexes imported documents for RAG while excluding them from graph candidates',async()=>{
  const s=await setup('async','success',true,false,{ASSET_GRAPH_ENABLED:'true'});
  s.apiConfig.kb.contentAssetEnabled=true;
  const config=mockOssUploadConfig(s.workerConfig);
  config.kb.contentAssetEnabled=true;
  const assets=new ContentAssetService(s.apiPool,s.apiConfig.appTokenSecret!,s.apiConfig);
  const files=new AssetFileExtractionJobs(s.workerPool,config,s.storage,new ContentAssetService(s.workerPool,'',config));
  const contentAssetIndex=new ContentAssetIndexJobs(s.workerPool,config);
  const engine=createTestTaskEngine(s.workerPool,120000,{fileExtraction:files,contentAssetIndex});
  const phrase='Ceramic rotor calibration';
  const passage=phrase+' must be verified with the graphite reference gauge.';
  const generate=vi.fn<ReturnType<typeof graphGenerator>>(async body=>{
   if('text' in body)return {items:[{text:phrase,evidence:String(body.text)}]};
   const {candidates}=body as {candidates:Array<{source:string;excerpt:string}>};
   expect(candidates).toEqual([{source:phrase,excerpt:passage}]);
   return {selected:[0],displayPriorities:[2]};
  });
  const vectorIndex=graphVectorFixture();
  const processor=new GraphProcessor(s.workerPool,config,generate,undefined,undefined,undefined,vectorIndex);
  const runGraph=()=>processor.run(AbortSignal.timeout(30_000));
  const headers=fixtureScopeHeaders(s.bearer);
  const fileOriginal=async (name:string)=>{
   const resourceId=randomUUID(),key=randomUUID();
   await s.storage.put(key,Readable.from([pdf]),'application/pdf',pdf.length);
   await root.query(`INSERT INTO resources(resource_id,user_id,file_name,mime_type,size_bytes,object_key,object_version,storage_driver,storage_bucket,status)
    VALUES($1,$2,$3,'application/pdf',$4,$5,'oss-version:r1','aliyun-oss',$6,'ready')`,
    [resourceId,s.scope.userId,name,pdf.length,key,testOssConfig.bucket]);
   return {resourceId,usage:'original'};
  };
  const recall=async (mode:string)=>{
   const response=await s.api.inject({method:'POST',url:'/internal/v1/rag/query',headers,
    payload:{query:phrase,mode,sourceType:'content_asset'}});
   expect(response.statusCode,response.body).toBe(200);
   return response.json().data.results.map((row:{documentKey:string})=>row.documentKey);
  };
  const runDocument=async(fileName:string)=>{
   expectedDocumentFileName=fileName;
   const {rows:[task]}=await root.query<{id:string}>(`SELECT id FROM tasks WHERE user_id=$1
    AND kind='content-asset.extract-original' AND state='queued' ORDER BY created_at LIMIT 1`,[s.scope.userId]);
   expect(await s.run(await s.attempt(task!.id),engine)).toBeUndefined();
  };
  try{
   extractedFixtureText=passage;
   const fresh=await assets.createContentAsset(s.scope,{sourceKind:'home_upload',assetKind:'file',title:'New document',parts:{raw:''},
    resourceRefs:[await fileOriginal('measurements.PDF')]},randomUUID());
   await runDocument('measurements.PDF');
   expect((await assets.getContentAsset(s.scope,fresh.contentAssetId)).parts.raw?.contentMarkdown).toBe(passage);
   const {rows:[freshBuild]}=await root.query<{task_id:string}>(`SELECT task_id FROM kb_content_asset_hybrid_builds WHERE source_id=$1`,[fresh.contentAssetId]);
   expect(await s.run(await s.attempt(freshBuild!.task_id),engine)).toBeUndefined();
   expect((await root.query("SELECT 1 FROM tasks WHERE user_id=$1 AND kind='content-asset.initial-outline'",[s.scope.userId])).rowCount).toBe(0);
   await vi.waitFor(async()=>expect(await recall('keyword')).toContain(fresh.contentAssetId),{timeout:5000});
   for (const field of ['name','keyword']) {
    const search=await s.api.inject({url:`/api/v1/content-assets?${field}=MEASUREMENTS`,headers});
    expect(search.json().data.items.map((item:{contentAssetId:string})=>item.contentAssetId)).toEqual([fresh.contentAssetId]);
   }

   // Attaching an original hides the previous publication until parsing finishes.
   const legacy=await assets.createContentAsset(s.scope,{sourceKind:'home_upload',assetKind:'file',title:'Already indexed',parts:{raw:passage}},randomUUID());
   const {rows:[build]}=await root.query(`SELECT id,task_id FROM kb_content_asset_hybrid_builds
    WHERE user_id=$1 AND source_id=$2`,[s.scope.userId,legacy.contentAssetId]);
   expect(await s.run(await s.attempt(build.task_id),engine)).toBeUndefined();
   await vi.waitFor(async()=>expect(await recall('keyword')).toContain(legacy.contentAssetId),{timeout:5000});
   await assets.updateContentAsset(s.scope,legacy.contentAssetId,
    {resourceRefs:[await fileOriginal('internal.pdf')]},legacy.etag,randomUUID());
   expect(await recall('keyword')).not.toContain(legacy.contentAssetId);
   await runDocument('internal.pdf');
   for(const mode of ['keyword','hybrid'])expect(await recall(mode)).toEqual(expect.arrayContaining([fresh.contentAssetId,legacy.contentAssetId]));
   expect(await recall('dense')).toEqual(config.manticore?[]:expect.arrayContaining([fresh.contentAssetId,legacy.contentAssetId]));
   expect((await root.query('SELECT published FROM kb_content_asset_hybrid_builds WHERE id=$1',[build.id])).rows[0].published).toBe(true);

   const archivedOutline='ARCHIVED OUTLINE ' + passage;
   await adoptGraphOutline(assets,s.scope,legacy.contentAssetId,archivedOutline);
   const {rows:[legacySource]}=await root.query(`INSERT INTO asset_graph_sources
    (user_id,asset_id,source_version,part,recommendations_ready,indexed,semantics)
    SELECT user_id,content_asset_id,selected_outline_run_id,'outline',true,true,$3 FROM content_assets
    WHERE user_id=$1 AND content_asset_id=$2 RETURNING source_version,index_generation`,
    [s.scope.userId,legacy.contentAssetId,JSON.stringify([{text:phrase,evidence:archivedOutline}])]);
   await vectorIndex.write({userId:s.scope.userId,assetId:legacy.contentAssetId,version:legacySource.source_version,
     generation:legacySource.index_generation},[[1]],[{text:phrase,evidence:archivedOutline}],AbortSignal.timeout(1000));
   expect(await runGraph()).toBe(false);
   expect(generate).not.toHaveBeenCalled();

   const eligible=await assets.createContentAsset(s.scope,{sourceKind:'home_upload',assetKind:'creative',title:'Notes',parts:{raw:phrase}},randomUUID());
   const source=await assets.createContentAsset(s.scope,{sourceKind:'home_upload',assetKind:'creative',title:'Follow-up',parts:{raw:phrase}},randomUUID());
   await adoptGraphOutline(assets,s.scope,eligible.contentAssetId,passage);
   expect(await runGraph()).toBe(true);
   expect(await runGraph()).toBe(false);
   await adoptGraphOutline(assets,s.scope,source.contentAssetId,phrase);
   expect(await runGraph()).toBe(true);
   expect(await runGraph()).toBe(false);
   expect(generate.mock.calls.map(([body])=>body)).toEqual([
    {step:'extract',text:passage},{step:'extract',text:phrase},
    {step:'select',candidates:[{source:phrase,excerpt:passage}]},
   ]);
   const graph=await s.api.inject({url:'/api/v1/asset-graph',headers});
   expect(graph.statusCode,graph.body).toBe(200);
   expect(graph.json().data.edges).toEqual([{
    sourceId:[source.contentAssetId,eligible.contentAssetId].sort()[0],
    targetId:[source.contentAssetId,eligible.contentAssetId].sort()[1],
    displayPriority:2,
   }]);
  }finally{
   extractedFixtureText=undefined;
   await contentAssetIndex.close();await files.close();await s.close();
  }
 },60_000);
 async function sharedReceiptFixture(maxAttempts:number) {
  const s=await setup('async','pending',false,true);
  const config=mockOssUploadConfig(s.apiConfig),workerConfig=mockOssUploadConfig(s.workerConfig);
  config.manticore=workerConfig.manticore={url:baseUrl,token:'fixture'};
  const storage=new StorageService(s.apiPool,config,s.storage,s.uploads);
  const chat=new ChatAttachments(s.apiPool,new ResourceClaims(config,s.uploads),storage,config,new BillingService(s.apiPool,config));
  const jobs=new AssetFileExtractionJobs(s.workerPool,workerConfig,s.storage,new ContentAssetService(s.workerPool,'',workerConfig));
  const engine=createTestTaskEngine(s.workerPool,120_000,{fileExtraction:jobs});
  const scheduler=poolFor({...workerConfig,role:'scheduler',databaseUrl:process.env.TEST_DATABASE_SCHEDULER_URL!});
  const close=async()=>{fileStoreStatuses=undefined;await jobs.close();await scheduler.end();await s.close();};
  try{
   const item=await storage.createUpload(s.scope,{fileName:'source.pdf',mimeType:'application/pdf',sizeBytes:BigInt(pdf.length)},randomUUID());
   await s.storage.uploadPart(item.uploadUrl,pdf);
   await storage.complete(s.scope,item.uploadId,randomUUID());
   const draft={threadId:randomUUID(),messageId:randomUUID(),resourceId:item.resourceId};
   const preparation=await chat.prepare(s.scope,draft),id=preparation.taskId!;
   await root.query('UPDATE tasks SET max_attempts=$2 WHERE id=$1',[id,maxAttempts]);
   expect(await engine.execute(await s.attempt(id))).toBe(false);
   expect(await s.task(id)).toMatchObject({kind:'file-document.parse',state:'waiting_external'});
   const [remoteId,remote]=[...remoteJobs][0]!;
   await deliverCallback!(remote.callbackUrl,remoteId,remote.response);
   const due=async()=>{
    await root.query('UPDATE tasks SET available_at=now() WHERE id=$1',[id]);
    return s.attempt(id);
   };
   const recover=async()=>{
    const report=await createTaskScheduler(scheduler,{publish:async()=>{}}).recover();
    expect(report.failures).toEqual([]);
   };
   const receipt=async()=> (await root.query('SELECT terminal_state,consumed FROM document_parse_callbacks WHERE task_id=$1',[id])).rows[0];
   const assignment=async()=> (await root.query('SELECT settled FROM processing_node_assignments WHERE request_id LIKE $1',[id+':parse:%'])).rows[0];
   return {...s,id,engine,due,recover,receipt,assignment,close,chat,draft};
  }catch(error){await close();throw error;}
 }

 it.each(['scheduler','delivery','cancelled'] as const)('resumes a saved shared document on the last attempt after the node acknowledgment is interrupted (%s)',async recovery=>{
  const fixture=await sharedReceiptFixture(1);
  fileStoreStatuses=[];fileStoreCalls=0;
  const {id,engine}=fixture;
  // A fault after the business receipt has committed, before the task result.
  const completion=vi.spyOn(engine,'finish').mockImplementationOnce(async()=>{
   // Include a pre-upgrade completed receipt whose Redis acknowledgment was
   // recorded but whose PostgreSQL assignment was never marked settled.
   const previous=decodeDocumentReference((await fixture.task(id)).external_reference)!;
   await root.query('UPDATE processing_node_assignments SET settled=false,settled_at=NULL WHERE request_id=$1',[previous.requestId]);
   if(recovery!=='delivery')await root.query('UPDATE tasks SET external_reference=$2 WHERE id=$1',
    [id,encodeDocumentReference({...previous,receiptAttempt:undefined})]);
   await root.query("UPDATE tasks SET lease_until=clock_timestamp()-interval '2 seconds' WHERE id=$1",[id]);
   if(recovery!=='delivery')await fixture.recover();
   else await root.query("UPDATE tasks SET state='reconciling',lease_owner=NULL,lease_until=NULL,available_at=now() WHERE id=$1",[id]);
   throw Error('INTERRUPTED_ACK');
  });
  try {
   await expect(engine.execute(await fixture.due())).rejects.toThrow();
   expect(completion).toHaveBeenCalled();
   expect(await fixture.receipt()).toMatchObject({terminal_state:'completed',consumed:true});
   completion.mockRestore();
   if(recovery==='cancelled'){
    const service=new TaskService(fixture.apiPool,fixture.apiConfig.appTokenSecret!);
    expect((await service.mutate(fixture.scope,id,'cancel',randomUUID(),{})).task.state).toBe('cancel_requested');
    await fixture.recover();
   }
   const next=await engine.claim(id,randomUUID(),'extraction');
   expect(next).not.toBeNull();
   if(recovery==='cancelled'){
    expect(await fixture.run(next!,engine)).toMatchObject({code:'DOCUMENT_EXTRACTION_CANCELLED'});
   }else expect(await engine.execute(next!)).toBe(true);
   expect(await fixture.task(id)).toMatchObject({state:recovery==='cancelled'?'cancelled':'succeeded'});
   expect(await fixture.assignment()).toEqual({settled:true});
   expect((await root.query('SELECT count(*)::int n FROM task_results WHERE task_id=$1',[id])).rows[0].n).toBe(recovery==='cancelled'?0:1);
   expect(postCount).toBe(1);expect(fileStoreCalls).toBe(2);
  } finally {completion.mockRestore();await fixture.close();}
 });

 it('replays a shared terminal callback after the Redis acknowledgment committed before PostgreSQL',async()=>{
  const fixture=await sharedReceiptFixture(1);
  fileStoreStatuses=[];fileStoreCalls=0;
  const acknowledge=vi.spyOn(ProcessingNodes.prototype,'acknowledgeSettled').mockImplementationOnce(async function(this:ProcessingNodes,input){
   const node=await this.assigned(input.requestId,true),runtime=await this.runtime(node,false);
   await runtime.machine.acknowledgeSettled(input);
   throw new Error('INTERRUPTED_ASSIGNMENT_COMMIT');
  });
  try{
   expect(await fixture.run(await fixture.due(),fixture.engine)).toMatchObject({code:'DOCUMENT_PARSER_SETTLEMENT_PENDING'});
   expect(await fixture.assignment()).toEqual({settled:false});
   expect(await fixture.receipt()).toMatchObject({terminal_state:'completed',consumed:false});
   expect(fileStoreCalls).toBe(0);
   acknowledge.mockRestore();
   expect(await fixture.engine.execute(await fixture.due())).toBe(true);
   expect(await fixture.assignment()).toEqual({settled:true});
   expect(await fixture.receipt()).toMatchObject({consumed:true});
   expect(postCount).toBe(1);expect(fileStoreCalls).toBe(2);
  }finally{acknowledge.mockRestore();await fixture.close();}
 });

 it('bounds failed node confirmations and allows audited recovery without submitting another parser job',async()=>{
  const fixture=await sharedReceiptFixture(1);
  fileStoreStatuses=[];fileStoreCalls=0;
  const acknowledge=vi.spyOn(ProcessingNodes.prototype,'acknowledgeSettled').mockRejectedValue(new Error('REDIS_UNAVAILABLE'));
  const admin=poolFor({...fixture.workerConfig,role:'admin',databaseUrl:process.env.TEST_DATABASE_ADMIN_URL!});
  try{
   expect(await fixture.run(await fixture.due(),fixture.engine)).toMatchObject({code:'DOCUMENT_PARSER_SETTLEMENT_PENDING'});
   expect(await fixture.task(fixture.id)).toMatchObject({state:'waiting_external'});
   expect(await fixture.run(await fixture.due(),fixture.engine)).toMatchObject({code:'DOCUMENT_PARSER_SETTLEMENT_PENDING'});
   expect(await fixture.task(fixture.id)).toMatchObject({state:'failed',error_code:'DOCUMENT_PARSER_SETTLEMENT_PENDING'});
   expect(acknowledge).toHaveBeenCalledTimes(2);
   expect(await fixture.assignment()).toEqual({settled:false});
   expect(await fixture.receipt()).toMatchObject({terminal_state:'completed',consumed:false});
   expect(await fixture.engine.claim(fixture.id,randomUUID(),'extraction')).toBeNull();
   expect((await fixture.chat.prepare(fixture.scope,{...fixture.draft,retryOfTaskId:fixture.id})).taskId).toBe(fixture.id);
   expect((await root.query("SELECT count(*)::int n FROM tasks WHERE user_id=$1 AND kind='file-document.parse'",[fixture.scope.userId])).rows[0].n).toBe(1);
   acknowledge.mockRestore();
   await new TaskService(admin,'fixture-admin-secret-'.repeat(3)).adminRetry(
    {adminId:randomUUID(),sessionId:randomUUID(),username:'fixture',role:'superadmin'},fixture.id,randomUUID(),'settle saved callback','trace');
   expect(await fixture.engine.execute(await fixture.due())).toBe(true);
   expect(await fixture.task(fixture.id)).toMatchObject({state:'succeeded'});
   expect(await fixture.assignment()).toEqual({settled:true});
   expect(await fixture.receipt()).toMatchObject({consumed:true});
   expect(postCount).toBe(1);expect(fileStoreCalls).toBe(2);
  }finally{acknowledge.mockRestore();await admin.end();await fixture.close();}
 });

 it('cancels shared index retries without sending a second parser request',async()=>{
  const fixture=await sharedReceiptFixture(3);
  fileStoreStatuses=[503];fileStoreCalls=0;
  try{
   expect(await fixture.run(await fixture.due(),fixture.engine)).toMatchObject({code:'FILE_DOCUMENT_STORE_UNAVAILABLE'});
   expect(await fixture.task(fixture.id)).toMatchObject({state:'retry_scheduled'});
   await new TaskService(fixture.apiPool,fixture.apiConfig.appTokenSecret!).mutate(fixture.scope,fixture.id,'cancel',randomUUID(),{});
   await fixture.recover();
   await fixture.run(await fixture.due(),fixture.engine);
   expect(await fixture.task(fixture.id)).toMatchObject({state:'cancelled'});
   expect(await fixture.assignment()).toEqual({settled:true});
   expect(await fixture.receipt()).toMatchObject({consumed:true});
   expect(postCount).toBe(1);expect(fileStoreCalls).toBe(1);
   expect((await root.query('SELECT 1 FROM task_results WHERE task_id=$1',[fixture.id])).rowCount).toBe(0);
  }finally{await fixture.close();}
 });

 it.each([
  {statuses:[400],failed:true,failures:1},
  {statuses:[429],failed:false,failures:1},
  {statuses:[503],failed:false,failures:1},
  {statuses:[503,503,503,503,503],failed:true,failures:3},
 ])('bounds shared document index failures using the original callback ($statuses)',async ({statuses,failed,failures})=>{
  const fixture=await sharedReceiptFixture(3);
  fileStoreStatuses=[...statuses];fileStoreCalls=0;
  try{
   for(let n=0;n<failures;n++){
    const attempt=await fixture.due();
    const error=await fixture.run(attempt,fixture.engine);
    expect(error).toMatchObject({code:'FILE_DOCUMENT_STORE_UNAVAILABLE',retryable:statuses[0]!==400});
    if(n+1<failures||!failed){
     expect(await fixture.task(fixture.id)).toMatchObject({state:'retry_scheduled'});
     expect(await fixture.receipt()).toMatchObject({terminal_state:'completed',consumed:false});
     await root.query("UPDATE document_parse_callbacks SET deadline_at=clock_timestamp()-interval '1 minute' WHERE task_id=$1",[fixture.id]);
    }
   }
   if(!failed)expect(await fixture.engine.execute(await fixture.due())).toBe(true);
   expect(await fixture.task(fixture.id)).toMatchObject(failed?{state:'failed',error_code:'FILE_DOCUMENT_STORE_UNAVAILABLE'}:{state:'succeeded'});
   expect(await fixture.receipt()).toMatchObject({terminal_state:'completed',consumed:true});
   expect(await fixture.assignment()).toEqual({settled:true});
   expect(postCount).toBe(1);
   expect(fileStoreCalls).toBe(failures+(failed?0:2));
  }finally{await fixture.close();}
 });

 it('commits the parsed document and indexed continuation under the same task ID', async () => {
  const fixture=await setup('async','pending');
  try {
   const created=await fixture.start();
   await root.query('UPDATE tasks SET max_attempts=1 WHERE id=$1',[created.jobId]);
   const parsing=await fixture.attempt(created.jobId);
   expect(parsing.task.queue).toBe('extraction');
   expect(await fixture.engine.execute(parsing)).toBe(false);
   expect(await fixture.task(created.jobId)).toMatchObject({queue:'extraction',state:'waiting_external'});
   const [remoteId,remote]=[...remoteJobs.entries()][0]!;
   await deliverCallback!(remote.callbackUrl,remoteId,remote.response);
   const resumed=await fixture.attempt(created.jobId);
   expect(await fixture.engine.execute(resumed)).toBe(false);
   expect(await fixture.task(created.jobId)).toMatchObject({
    queue:'indexing',state:'queued',attempt_no:2,resume_count:2,result_id:null,lease_owner:null,
   });
   const parsed=(await root.query('SELECT canonical_content_uri FROM rag_ingestion_versions WHERE id=$1',
    [created.documentVersionId])).rows[0];
   expect(parsed.canonical_content_uri).toBeTruthy();
   expect(await fixture.engine.claim(created.jobId,randomUUID(),'extraction')).toBeNull();
   const indexing=await fixture.attempt(created.jobId);
   expect(indexing.task.queue).toBe('indexing');
   expect(indexing.task.attempt_no-indexing.task.resume_count).toBe(1);
   expect(await fixture.engine.execute(indexing)).toBe(true);
   expect(await fixture.engine.execute(indexing)).toBe(false);
   expect(postCount).toBe(1);
   const { rows }=await root.query('SELECT task_id FROM task_results WHERE task_id=$1',[created.jobId]);
   expect(rows).toEqual([{task_id:created.jobId}]);
  } finally { await fixture.close(); }
 });
 it.each(['success','logout','blank-file','pending','suspended-queued','suspended-callback','suspended-running','suspended-cancel-callback','suspended-cancel-timeout','suspended-before-save','suspended-before-job-id'] as const)('chat PDF settles the parser receipt and preserves the attachment (%s)', async state => {
  const pending = state !== 'success' && state !== 'blank-file' && state !== 'logout';
  const s=await setup('async',pending ? 'pending' : state==='logout'?'success':state,false,false,{HUAHUO_AGENT_BASE_URL:baseUrl});
  autoCallback=!pending;
  const workerConfig=mockOssUploadConfig(s.workerConfig);
  const chat=new ChatJobs(s.workerPool,new StorageService(s.workerPool,workerConfig,s.storage));
  const engine=createTestTaskEngine(s.workerPool, 120000, { chat: chat });
  const storageReads=vi.spyOn(s.storage,'read');
  chatInputs=[];
  try {
   const resourceId=randomUUID();
   const object=await s.storage.put(resourceId,Readable.from([pdf]),'application/pdf',pdf.length);
   await root.query(`INSERT INTO resources(resource_id,user_id,file_name,mime_type,size_bytes,object_key,object_version,storage_driver,storage_bucket,status)
    VALUES($1,$2,'source.pdf','application/pdf',$3,$4,$5,'aliyun-oss',$6,'ready')`,
    [resourceId,s.scope.userId,pdf.length,resourceId,object.version,testOssConfig.bucket]);
   const headers=fixtureScopeHeaders(s.bearer);
   const post=(url:string,payload:object)=>s.api.inject({method:'POST',url,headers:{...headers,'x-idempotency-key':randomUUID()},payload});
   const conversation=await post('/api/v1/chat/conversations',{});
   expect(conversation.statusCode,conversation.body).toBe(201);
   const path='/api/v1/chat/conversations/'+conversation.json().data.conversationId+'/messages';
   const sent=await post(path,{input:{type:'file',resourceId}});
   expect(sent.statusCode,sent.body).toBe(202);
   const id=sent.json().data.runId;
   if (state === 'suspended-before-job-id') {
    scenario='accepted-without-reply';
    const attempt=await s.attempt(id);
    await expect(engine.execute(attempt)).rejects.toMatchObject({code:'DOCUMENT_PARSER_EXECUTION_UNKNOWN'});
    expect(decodeDocumentReference((await s.task(id)).external_reference)).toMatchObject({phase:'intent'});
    await root.query("UPDATE users SET status='suspended' WHERE id=$1",[s.scope.userId]);
    await engine.fail(attempt,'CHAT_ACCOUNT_UNAVAILABLE',false);
    expect(decodeDocumentReference((await s.task(id)).external_reference)).toMatchObject({phase:'intent',stopError:'CHAT_ACCOUNT_UNAVAILABLE'});
    expect(await pendingDelay(id)).toBeGreaterThan(60_000);
    expect(await redis.zcard(s.nodePrefix+':active')).toBe(1);
    const [jobId,job]=[...remoteJobs][0]!;
    await deliverCallback!(job.callbackUrl,jobId,job.response);
    expect((await root.query('SELECT terminal_state,result FROM document_parse_callbacks WHERE task_id=$1',[id])).rows)
     .toEqual([{terminal_state:'completed',result:null}]);
    await engine.execute(await s.attempt(id));
    expect(await s.task(id)).toMatchObject({state:'failed',external_state:'none',error_code:'CHAT_ACCOUNT_UNAVAILABLE'});
    expect(await redis.zcard(s.nodePrefix+':active')).toBe(0);
    expect(postCount).toBe(1);
    expect(deleteCount).toBe(0);
    expect(chatInputs).toEqual([]);
    return;
   }
   if (state.startsWith('suspended-')) {
    await root.query("UPDATE processing_nodes SET config=jsonb_set(config,'{concurrency}','2') WHERE id=$1",[s.nodeId]);
    const first = (await s.start()).jobId;
    await s.run(await s.attempt(first));
    const second = state === 'suspended-queued' ? (await s.start()).jobId : undefined;
    if (second) await s.run(await s.attempt(second));
    await engine.execute(await s.attempt(id));
    const queued = await s.task(id);
    expect(queued.state).toBe('waiting_external');
    const request = decodeDocumentReference(queued.external_reference)!;
    expect(request.phase).toBe(second ? 'bound' : 'job');
    const job = request.jobId ? remoteJobs.get(request.jobId)! : undefined;
    const next = await Promise.all([s.start(),s.start()]);
    if (state === 'suspended-queued') {
     for (let delivery=0;delivery<100;delivery++) {
      await root.query('UPDATE tasks SET available_at=now() WHERE id=$1',[id]);
      await engine.execute(await s.attempt(id));
     }
     expect(storageReads.mock.calls.filter(([key])=>key===resourceId)).toHaveLength(0);
    }
    await s.completeRemote(first);
    if (second) await s.completeRemote(second);
    const suspendAccount = async () => { await root.query("UPDATE users SET status='suspended' WHERE id=$1",[s.scope.userId]); };
    if (state === 'suspended-before-save') {
     hold=false;
     onGet=async()=>{onGet=undefined;await suspendAccount();};
    } else await suspendAccount();
    if (state === 'suspended-callback') await deliverCallback!(job!.callbackUrl,request.jobId!,job!.response);
    const cancelResponseLost = state === 'suspended-cancel-callback' || state === 'suspended-cancel-timeout';
    if (cancelResponseLost) scenario = 'cancel-error';
    await root.query('UPDATE tasks SET available_at=now() WHERE id=$1',[id]);
    if (state === 'suspended-before-save') await s.run(await s.attempt(id),engine);
    else await engine.execute(await s.attempt(id));
    if (cancelResponseLost) {
     const waiting = await s.task(id);
     expect(waiting.state).toBe('waiting_external');
     expect(decodeDocumentReference(waiting.external_reference)).toMatchObject({phase:'cancelling',stopError:'CHAT_ACCOUNT_UNAVAILABLE'});
     expect(await redis.zcard(s.nodePrefix+':active')).toBe(1);
     await root.query("UPDATE users SET status='active' WHERE id=$1",[s.scope.userId]);
     if (state === 'suspended-cancel-callback') {
      await deliverCallback!(job!.callbackUrl,request.jobId!,job!.response);
      expect((await root.query('SELECT terminal_state,result FROM document_parse_callbacks WHERE task_id=$1',[id])).rows)
       .toEqual([{terminal_state:'completed',result:null}]);
     } else {
      await root.query("UPDATE document_parse_callbacks SET deadline_at=now()-interval '1 second' WHERE task_id=$1",[id]);
      await root.query('UPDATE tasks SET available_at=now() WHERE id=$1',[id]);
     }
     await engine.execute(await s.attempt(id));
    }
    expect(await s.task(id)).toMatchObject({state:'failed',external_state:'none',error_code:'CHAT_ACCOUNT_UNAVAILABLE'});
    expect((await root.query('SELECT settled FROM processing_node_assignments WHERE request_id=$1',[request.requestId])).rows).toEqual([{settled:true}]);
    expect(await redis.zcard(s.nodePrefix+':waiting')).toBe(0);
    expect(await redis.zcard(s.nodePrefix+':active')).toBe(0);
    expect(deleteCount).toBe(cancelResponseLost || state === 'suspended-running' ? 1 : 0);
    if (job) {
     expect((await root.query('SELECT consumed,result FROM document_parse_callbacks WHERE task_id=$1',[id])).rows).toEqual([{consumed:true,result:null}]);
     await deliverCallback!(job.callbackUrl,request.jobId!,job.response);
     expect(await s.task(id)).toMatchObject({state:'failed',error_code:'CHAT_ACCOUNT_UNAVAILABLE'});
    }
    expect(chatInputs).toEqual([]);
    expect((await root.query('SELECT material_text FROM chat_turns WHERE run_id=$1',[id])).rows).toEqual([{material_text:null}]);
    await root.query("UPDATE users SET status='active' WHERE id=$1",[s.scope.userId]);
    for (const {jobId} of next) {
     await s.run(await s.attempt(jobId));
     expect(await s.task(jobId)).toMatchObject({external_state:'submitted'});
    }
    return;
   }
   if(state==='pending'){
    await engine.executeAndFollowHandoff(await s.attempt(id));
    expect((await s.task(id)).state).toBe('waiting_external');
    const conversationUrl=path.slice(0,-'/messages'.length);
    expect((await s.api.inject({method:'DELETE',url:conversationUrl,headers})).statusCode).toBe(202);
    const [jobId,job]=[...remoteJobs.entries()][0]!;
    await deliverCallback!(job.callbackUrl,jobId,job.response);
    expect((await root.query('SELECT result,terminal_state FROM document_parse_callbacks WHERE task_id=$1',[id])).rows[0])
      .toEqual({result:null,terminal_state:'completed'});
    await s.run(await s.attempt(id),engine);
    expect((await s.task(id)).state).toBe('cancelled');
    await cleanDeletedChats(s.workerPool,baseUrl);
    expect((await s.api.inject({method:'DELETE',url:conversationUrl,headers})).statusCode).toBe(204);
    expect(chatInputs).toEqual([]);
    return;
   }
   if(state==='logout')await root.query('UPDATE user_sessions SET revoked_at=now() WHERE id=$1',[s.scope.sessionId]);
   await s.run(await s.attempt(id),engine);
   if(state==='logout')await root.query('UPDATE user_sessions SET revoked_at=NULL WHERE id=$1',[s.scope.sessionId]);
   expect(errors).toEqual([]);
   const task=await s.task(id);
   expect(task,JSON.stringify({state:task.state,code:task.error_code})).toMatchObject(
    state==='success'||state==='logout'?{state:'succeeded'}:{state:'failed',error_code:'CHAT_FILE_UNREADABLE'});
   expect((await root.query('SELECT consumed FROM document_parse_callbacks WHERE task_id=$1',[id])).rows[0]?.consumed).toBe(true);
   expect((await root.query('SELECT count(*) FROM resource_refs WHERE resource_id=$1',[resourceId])).rows[0].count).toBe('1');
   expect(postCount).toBe(1);
   expect(storageReads.mock.calls.filter(([key,range])=>key===resourceId&&range)).toHaveLength(1);
   if(state==='success'||state==='logout'){
    expect(chatInputs[0]).toContain('Native body');
    expect(chatInputs[0]).not.toContain('KBIMAGE');
    const follow=await post(path,{input:{type:'text',text:'表里的金额是多少？'}});
    await s.run(await s.attempt(follow.json().data.runId),engine);
    expect((await s.api.inject({url:path,headers})).json().data.items.at(-1).text).toBe('3000000.00');
   }else expect(chatInputs).toEqual([]);
   const deletion=await s.api.inject({method:'DELETE',url:path.slice(0,-'/messages'.length),headers});
   expect(deletion.statusCode).toBe(202);
   await cleanDeletedChats(s.workerPool,baseUrl);
   expect((await root.query('SELECT 1 FROM document_parse_callbacks WHERE task_id=$1',[id])).rowCount).toBe(0);
   const [jobId,job]=[...remoteJobs.entries()][0]!;
   const late=await s.api.inject({method:'POST',url:new URL(job.callbackUrl).pathname,payload:{
    event:'extraction.completed',event_id:randomUUID(),job_id:jobId,state:'completed',result:job.response}});
   expect(late.statusCode).toBe(404);
  } finally { storageReads.mockRestore();chatInputs=undefined;await chat.close();await s.close(); }
 },15000);
 it.skipIf(!photoFixture)('reads an uploaded image through the real local Docling service and returns its OCR in asset detail',async()=>{
  const folder=photoFixture!;
  const origin=new URL((await readFile(join(folder,'parser-origin.txt'),'utf8')).trim());
  if(origin.protocol!=='http:' || origin.hostname!=='127.0.0.1' || !origin.port || origin.href!==origin.origin+'/')throw Error('LOOPBACK_DOCLING_REQUIRED');
  const image=await readFile(join(folder,realPhotoName));
  const expected=(await readFile(join(folder,'expected.txt'),'utf8')).trim();
  expect(expected.length).toBeGreaterThan(0);
  const s=await setup('async','success',false,true);
  const apiConfig=mockOssUploadConfig(s.apiConfig),workerConfig=mockOssUploadConfig(s.workerConfig);
  const api=await buildApiServer({config:apiConfig});
  const assets=new ContentAssetService(s.workerPool,workerConfig.appTokenSecret!,workerConfig);
  const files=new AssetFileExtractionJobs(s.workerPool,workerConfig,s.storage,assets);
  const engine=createTestTaskEngine(s.workerPool, 120000, { fileExtraction: files });
  try{
   const address=new URL(await api.listen({host:'127.0.0.1',port:0}));
   workerConfig.apiServiceBaseUrl='http://host.docker.internal:'+address.port;
   await root.query(`UPDATE processing_nodes SET config=config||jsonb_build_object('baseUrl',$2::text,'healthPath','/ready') WHERE id=$1`,[s.nodeId,origin.origin]);
   const id=randomUUID(),key=randomUUID(),mime=realPhotoName.toLowerCase().endsWith('.png')?'image/png':'image/jpeg';
   await s.storage.putFile(key,join(folder,realPhotoName),mime,randomUUID());
   const meta=await s.storage.head(key);
   await root.query(`INSERT INTO resources(resource_id,user_id,file_name,mime_type,size_bytes,object_key,object_version,storage_driver,storage_bucket,status)
     VALUES($1,$2,$3,$4,$5,$6,$7,'aliyun-oss',$8,'ready')`,[id,s.scope.userId,realPhotoName,mime,image.length,key,meta.version,testOssConfig.bucket]);
   const headers=fixtureScopeHeaders(s.bearer);
   const created=await api.inject({method:'POST',url:'/api/v1/content-assets',headers:{...headers,'x-idempotency-key':randomUUID()},
    payload:{sourceKind:'home_upload',assetKind:'image',title:'单图识字验收',parts:{raw:'![图片 1](asset://'+id+')'}}});
   expect(created.statusCode,created.body).toBe(200);
   const assetId=created.json().data.contentAssetId;
   const {rows:[job]}=await root.query<{id:string}>(`SELECT t.id FROM content_jobs j JOIN tasks t ON j.task_id=t.id WHERE j.content_asset_id=$1 AND t.kind='content-asset.extract-original'`,[assetId]);
   expect(job).toBeDefined();
   const taskId=job!.id;
   await useLegacyPhotoJob(taskId,id,key,meta.version,realPhotoName,mime);
   await engine.executeAndFollowHandoff(await s.attempt(taskId));
   const receipt=await vi.waitFor(async()=>{
    const {rows:[row]}=await root.query(`SELECT job_id,terminal_state,result FROM document_parse_callbacks WHERE task_id=$1`,[taskId]);
    expect(row?.terminal_state).toBe('completed');
    return row!;
   },{timeout:180000,interval:250});
   await writeFile(join(folder,'docling-result.json'),JSON.stringify(receipt.result,null,2));
   const parsed=receipt.result.results[0];
   expect(parsed?.metadata?.ocr_used,JSON.stringify(receipt.result.errors)).toBe(true);
   expect(parsed.source_resource_id).toBe(id);
   expect(parsed.parse_run_id).toBe(taskId);
   const text:string=parsed.content;
   const resumed=await s.attempt(taskId);
   await engine.executeAndFollowHandoff(resumed);
   const detail=await api.inject({url:'/api/v1/content-assets/'+assetId,headers});
   expect(detail.statusCode,detail.body).toBe(200);
   const data=detail.json().data;
   const raw:string=data.content.text;
   const outlines=await root.query('SELECT id,state FROM tasks WHERE user_id=$1 AND external_reference=$2 AND kind=$3',
    [s.scope.userId,'initial-outline:'+assetId+':'+data.rawPartRevisionId,'content-asset.initial-outline']);
   await writeFile(join(folder,'asset-result.json'),JSON.stringify({assetId,taskId,parserJobId:receipt.job_id,ocrStatus:data.ocrStatus,raw,outlineTasks:outlines.rows},null,2));
   expect(text).toContain(expected);
   expect(data.ocrStatus).toBe('succeeded');
   expect(raw).toMatch(/^!\[图片 1\]/u);
   expect(raw.endsWith('\n\n'+plainText(text.trim()))).toBe(true);
   expect(data.content.resources).toMatchObject([{resourceId:id,usage:'original'}]);
   expect(data.content.format).toBe('markdown');
   expect((await s.task(taskId)).state).toBe('succeeded');
   expect(outlines.rows).toHaveLength(0);
  }finally{await files.close();await api.close();await s.close();}
 },240000);
 it.each(['success','blank','edited'] as const)('drains a legacy photo OCR task and protects the original (%s)',async mode=>{
  const s=await setup('async');
  const config=mockOssUploadConfig(s.workerConfig);
  const assets=new ContentAssetService(s.workerPool,config.appTokenSecret!,config);
  const api=new ContentAssetService(s.apiPool,config.appTokenSecret!,mockOssUploadConfig(s.apiConfig));
  const files=new AssetFileExtractionJobs(s.workerPool,config,s.storage,assets);
  const engine=createTestTaskEngine(s.workerPool, 120000, { fileExtraction: files });
  try {
   const resourceId=randomUUID(),key=randomUUID();
   await root.query(`INSERT INTO resources(resource_id,user_id,file_name,mime_type,size_bytes,object_key,object_version,storage_driver,storage_bucket,status)
    VALUES($1,$2,$6,$7,$3,$4,'oss-version:1','aliyun-oss',$5,'ready')`,[resourceId,s.scope.userId,photoBytes.length,key,testOssConfig.bucket,photoName,photoMime]);
   await s.storage.put(key,Readable.from([photoBytes]),photoMime,photoBytes.length);
   const raw='![图片 1](asset://'+resourceId+')';
   const input={sourceKind:'home_upload' as const,title:'图片笔记',assetKind:'image' as const,parts:{raw}};
   const idem=randomUUID();
   const asset=await api.createContentAsset(s.scope,input,idem);
   expect((await api.createContentAsset(s.scope,input,idem)).contentAssetId).toBe(asset.contentAssetId);
   const tasks=async(kind:string)=>(await root.query<{id:string}>('SELECT id FROM tasks WHERE kind=$1 AND user_id=$2',[kind,s.scope.userId])).rows;
   const jobs=await tasks('content-asset.extract-original');
   expect(jobs).toHaveLength(1);
   await useLegacyPhotoJob(jobs[0]!.id,resourceId,key,'oss-version:1',photoName,photoMime);
   expect((await api.getContentAsset(s.scope,asset.contentAssetId)).ocrStatus).toBe('processing');
   if(mode==='blank')scenario='blank-file';
   if(mode==='edited')beforeAsyncReply=async()=>{await api.updateContentAsset(s.scope,asset.contentAssetId,{parts:{raw:'用户编辑'}},asset.etag,randomUUID());};
   await s.run(await s.attempt(jobs[0]!.id),engine);
   expect(errors).toEqual([]);
   expect(requests[0]).toMatchObject({contexts:[{source_resource_id:resourceId,parse_run_id:jobs[0]!.id}],config:{ocr_enabled:true,export_images:false}});
   expect((await s.task(jobs[0]!.id)).state).toBe('succeeded');
   const detail=await api.getContentAsset(s.scope,asset.contentAssetId);
   expect(detail.ocrStatus).toBe(mode==='edited'?undefined:mode==='blank'?'no_text':'succeeded');
   const result=detail.parts.raw!.contentMarkdown;
   if(mode==='edited')expect(result).toBe('用户编辑');
   else expect(result).toContain(resourceId);
   expect(detail.resourceRefs.filter(ref=>ref.usage==='original')).toMatchObject([{resourceId,usage:'original'}]);
   if(mode==='success')expect(result).toContain(expectedPhotoText);
   const outlines=await tasks('content-asset.initial-outline');
   expect(outlines).toHaveLength(0);
   expect(detail.parts.outline!.contentMarkdown).toBe('');
  }finally{await files.close();await s.close();}
 },10000);
 it.each(['one','nine','long','edited','cleared','failed','unclosed','revoked','queued','legacy','gallery-only'] as const)('saves uploaded image interpretations without automatic outlines (%s)',async mode=>{
  const s=await setup('async','success',false,false,{ASSET_GRAPH_ENABLED:'true'});
  const apiConfig=mockOssUploadConfig(s.apiConfig), config=mockOssUploadConfig(s.workerConfig);
  config.agentBaseUrl=baseUrl;
  const api=await buildApiServer({config:apiConfig});
  const assets=new ContentAssetService(s.workerPool,config.appTokenSecret!,config);
  const fileJobs=new AssetFileExtractionJobs(s.workerPool,config,s.storage,assets);
  const expectedTexts=Array.from({length:mode==='one'?1:9},(_,index)=>
   [`图片 ${index+1} `,index%2===0?'公告中的原文':'草地上的小猫',mode==='long'?'长'.repeat(9000):''].join(''));
  if(mode==='one'||mode==='nine') expectedTexts[0]+=
   '\n\n## **核心信息提取**\n\n- 第一项\n- `第二项`\n\n> 说明\n\n| 名称 | 数量 |\n| --- | --- |\n| A | 2 |';
  if(mode==='unclosed') expectedTexts[0]+='\n\n```text\n未闭合';
  const resourceIds:string[]=expectedTexts.map(()=>randomUUID());
  const calls:string[]=[];
  const generate=vi.fn(async()=> 'unexpected automatic outline');
  const outline=new RecordingOutlineJobs(s.workerPool,{generate},assets);
  const engine=createTestTaskEngine(s.workerPool, 120000, { outline: outline, fileExtraction: fileJobs });
  try{
   for(const resourceId of resourceIds)await root.query(`INSERT INTO resources
    (resource_id,user_id,file_name,mime_type,size_bytes,object_key,object_version,storage_driver,storage_bucket,status)
    VALUES($1,$2,'sample.jpg','image/jpeg',1024,$1,'oss-version:fixture','aliyun-oss',$3,'ready')`,[resourceId,s.scope.userId,testOssConfig.bucket]);
   await root.query('UPDATE runtime_configuration SET "values"=$1,revision=revision+1',[JSON.stringify({'imageInterpretation.prompt':'根据图片决定如何解读'})]);
   const refs=resourceIds.map((id,index)=>`![图片 ${index+1}](asset://${id})`);
   const request={method:'POST' as const,url:'/api/v1/content-assets',headers:{...fixtureScopeHeaders(s.bearer),'x-idempotency-key':randomUUID()},
    payload:{sourceKind:'home_upload',assetKind:'image',title:'图片笔记',parts:{raw:refs.join('\n\n')}}};
   const created=await api.inject(request);
   expect(created.statusCode,created.body).toBe(200);
   const assetId=created.json().data.contentAssetId;
   const graphReceipts=async()=>(await root.query(
    'SELECT graph_source,graph_due_at FROM content_events WHERE object_id=$1 AND graph_source IS NOT NULL',[assetId])).rows;
   expect(await graphReceipts()).toHaveLength(0);
   expect((await api.inject(request)).json().data.contentAssetId).toBe(assetId);
   if (mode==='gallery-only') {
    // Previous writer queued the interpretation against an empty initial body.
    await root.query("UPDATE content_asset_parts SET content_markdown='' WHERE content_asset_id=$1 AND part='raw'",[assetId]);
    await root.query("DELETE FROM content_asset_resource_refs WHERE content_asset_id=$1 AND usage='inline-image'",[assetId]);
   }
   if (mode==='legacy') {
    const old=resourceIds.map(id=>`<KBIMAGE uuid="${id}" alt="图片" />`).join('\n\n');
    await root.query("UPDATE content_asset_parts SET content_markdown=$2 WHERE content_asset_id=$1 AND part='raw'",[assetId,old]);
    await root.query("DELETE FROM content_asset_resource_refs WHERE content_asset_id=$1 AND usage='original'",[assetId]);
   }
   const detail=async()=>api.inject({url:'/api/v1/content-assets/'+assetId,headers:fixtureScopeHeaders(s.bearer)});
   const readOutline=async()=> (await api.inject({url:'/api/v1/content-assets/'+assetId+'/parts/outline',headers:fixtureScopeHeaders(s.bearer)})).json().data;
   const pending=(await detail()).json().data;
   expect(pending.ocrStatus).toBe('processing');
   expect(pending.content.resources.map((ref:{resourceId:string})=>ref.resourceId)).toEqual(resourceIds);
   const imageIds=(value:string)=>Array.from(value.matchAll(/!\[.*?\]\(<([^>]+)>\)/gu),m=>new URL(m[1]!).pathname.split('/').at(-1));
   if(mode!=='gallery-only') expect(imageIds(pending.content.text)).toEqual(resourceIds);
   expect(await readOutline()).toMatchObject({status:'idle',taskId:null});
   const tasks=async(kind:string)=>(await root.query<{id:string}>('SELECT id FROM tasks WHERE user_id=$1 AND kind=$2',[s.scope.userId,kind])).rows;
   const jobs=await tasks('content-asset.extract-original');
   expect(jobs).toHaveLength(1);
   expect(await tasks('content-asset.initial-outline')).toHaveLength(0);
   interpretImage=async({imageUrl,prompt},session)=>{
    expect(session).toBe(s.scope.sessionId);
    expect(prompt).toBe('根据图片决定如何解读');
    const id=new URL(imageUrl).pathname.split('/').at(-1)!;
    const index=resourceIds.indexOf(id);
    expect(index).toBeGreaterThanOrEqual(0);
    calls.push(id);
    if(index===0){
     if(mode==='edited'||mode==='cleared') await new ContentAssetService(s.apiPool,apiConfig.appTokenSecret!,apiConfig)
      .updateContentAsset(s.scope,assetId,{parts:{raw:mode==='edited'?'用户已编辑':''}},created.json().data.etag,randomUUID());
     if(mode==='failed') return '';
     await new Promise(resolve=>setTimeout(resolve,50));
    }
    return expectedTexts[index]!;
   };
   if(mode==='revoked')await root.query('UPDATE user_sessions SET revoked_at=now() WHERE id=$1',[s.scope.sessionId]);
   const result=await s.run(await s.attempt(jobs[0]!.id),engine);
   expect(postCount).toBe(0);
   expect(await tasks('content-asset.initial-outline')).toHaveLength(0);
   expect((await root.query('SELECT initial_outline_pending FROM content_assets WHERE content_asset_id=$1',[assetId])).rows[0])
    .toEqual({initial_outline_pending:false});
   if(mode==='revoked'){
    expect((await detail()).statusCode).toBe(401);
    await root.query('UPDATE user_sessions SET revoked_at=NULL WHERE id=$1',[s.scope.sessionId]);
   }
   const data=(await detail()).json().data;
   const raw=data.content.text;
   expect(data.content.resources.map((ref:{resourceId:string})=>ref.resourceId)).toEqual(resourceIds);
   expect(data.content.resources.every((ref:{usage:string})=>ref.usage==='original')).toBe(true);
   if(mode==='edited'||mode==='cleared'||mode==='failed'||mode==='unclosed'){
    expect(data.ocrStatus).toBe(mode==='edited'||mode==='cleared'?undefined:'failed');
    if(mode==='edited')expect(raw).toBe('用户已编辑');
    else if(mode==='cleared')expect(raw).toBeNull();
    else expect(imageIds(raw)).toEqual(resourceIds);
    expect(await graphReceipts()).toHaveLength(0);
    return;
   }
   expect(result).toBeUndefined();
   expect(calls.sort()).toEqual([...resourceIds].sort());
   expect(data.ocrStatus).toBe('succeeded');
   expect(data.content.format).toBe('markdown');
   expect(imageIds(raw)).toEqual(resourceIds);
   expect(raw.replace(/!\[.*?\]\(<[^>]+>\)\n\n/gu,'')).toBe(expectedTexts.join('\n\n'));
   expect(await readOutline()).toMatchObject({status:'idle',taskId:null,contentMarkdown:''});
   if(mode==='queued'){
    // Simulate a first-outline task already enqueued by a previous Worker version.
    const revision=data.rawPartRevisionId;
    await transaction(root,async tx=>{
     await tx.query('UPDATE content_assets SET initial_outline_pending=true WHERE content_asset_id=$1',[assetId]);
     await enqueueInitialOutline(tx,s.scope,assetId,revision,raw);
    });
    const [queued]=await tasks('content-asset.initial-outline');
    await engine.executeAndFollowHandoff(await s.attempt(queued!.id));
    expect((await s.task(queued!.id)).state).toBe('succeeded');
   }
   expect(generate).not.toHaveBeenCalled();
   expect((await root.query('SELECT id FROM ai_template_runs WHERE content_asset_id=$1',[assetId])).rowCount).toBe(0);
   if(mode==='one'||mode==='nine'){
    expect(await graphReceipts()).toMatchObject([{
     graph_source:{part:'raw',version:data.rawPartRevisionId},
     graph_due_at:expect.any(Date),
    }]);
    const graphGenerate=vi.fn<ReturnType<typeof graphGenerator>>(
     async body=>'text' in body?{items:[{text:'公告中的原文',evidence:'公告中的原文'}]}:{selected:[0],displayPriorities:[2]});
    const graph=new GraphProcessor(s.workerPool,config,graphGenerate,undefined,undefined,undefined,graphVectorFixture());
    expect(await graph.run(AbortSignal.timeout(2000))).toBe(true);
    expect(await graph.run(AbortSignal.timeout(2000))).toBe(false);
    expect(graphGenerate.mock.calls.map(([body])=>body)).toEqual([
     {step:'extract',text:expect.stringContaining('公告中的原文')},
    ]);
    expect(JSON.stringify(graphGenerate.mock.calls[0]![0])).not.toContain(resourceIds[0]);
    expect((await root.query(
     'SELECT part,source_version,recommendations_ready FROM asset_graph_sources WHERE asset_id=$1',[assetId])).rows)
     .toEqual([{part:'raw',source_version:data.rawPartRevisionId,recommendations_ready:true}]);
    const apiAssets=new ContentAssetService(s.apiPool,apiConfig.appTokenSecret!,apiConfig);
    await adoptGraphOutline(apiAssets,s.scope,assetId,'手动纲要');
    expect(await graphReceipts()).toHaveLength(1);
    expect(await graph.run(AbortSignal.timeout(2000))).toBe(false);
    const note=await apiAssets.createContentAsset(s.scope,{sourceKind:'home_upload',assetKind:'creative',title:'公告',parts:{raw:'公告中的原文'}},randomUUID());
    await adoptGraphOutline(apiAssets,s.scope,note.contentAssetId,'公告中的原文');
    expect(await graph.run(AbortSignal.timeout(2000))).toBe(true);
    expect(await graph.run(AbortSignal.timeout(2000))).toBe(false);
    const focus=await api.inject({url:'/api/v1/asset-graph?focusAssetId='+assetId,headers:fixtureScopeHeaders(s.bearer)});
    expect(focus.statusCode,focus.body).toBe(200);
    expect(focus.json().data.edges).toEqual([{
     sourceId:[assetId,note.contentAssetId].sort()[0],targetId:[assetId,note.contentAssetId].sort()[1],
     displayPriority:2,
    }]);
   }
  }finally{interpretImage=undefined;await fileJobs.close();await api.close();await s.close();}
 },15000);
 it.each([
  {mode:'pdf'},
  {mode:'word',fileName:'source.DOCX',mimeType:'application/vnd.openxmlformats-officedocument.wordprocessingml.document'},
  {mode:'excel',fileName:'source.xlsx',mimeType:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'},
  {mode:'powerpoint',fileName:'source.pptx',mimeType:'application/vnd.openxmlformats-officedocument.presentationml.presentation'},
  {mode:'prefilled'},
  {mode:'markdown',fileName:'source.md',mimeType:'text/markdown'},
  {mode:'text',fileName:'source.txt',mimeType:'text/plain'},
  {mode:'markdown-prefilled',fileName:'source.MD',mimeType:'text/markdown'},
  {mode:'text-prefilled',fileName:'source.TXT',mimeType:'text/plain'},
  {mode:'csv',fileName:'source.csv',mimeType:'text/csv'},
  {mode:'csv-prefilled',fileName:'source.CSV',mimeType:'text/csv'},
  {mode:'html',fileName:'source.html',mimeType:'text/html'},
  {mode:'htm-prefilled',fileName:'source.HTM',mimeType:'text/html'},
  {mode:'edited'}, {mode:'legacy'}, {mode:'blank'}, {mode:'attach'}, {mode:'unsupported',fileName:'legacy.doc'}, {mode:'replaced'},
 ])('applies the default document parsing and outline policy ($mode)',async ({mode,fileName='source.pdf',mimeType='application/pdf'})=>{
  const shared=Boolean(process.env.TEST_MANTICORE_URL);
  const s=await setup('async','success',false,false,{},shared);
  const config=mockOssUploadConfig(s.workerConfig);
  config.rag.sourceAllowedHosts=[];
  s.apiConfig.kb.contentAssetEnabled=true;
  config.kb.contentAssetEnabled=true;
  const apiAssets=new ContentAssetService(s.apiPool,s.apiConfig.appTokenSecret!,s.apiConfig);
  const workerAssets=new ContentAssetService(s.workerPool,'',config);
  const files=new AssetFileExtractionJobs(s.workerPool,config,s.storage,workerAssets);
  const engine=createTestTaskEngine(s.workerPool, 120000, { fileExtraction: files });
  try{
   const resourceId=randomUUID(),objectKey=randomUUID(),ref={resourceId,usage:'original'};
   expectedDocumentFileName=fileName;
   // This parser stub returns native Markdown for every submitted file.
   await s.storage.put(objectKey,Readable.from([pdf]),mimeType,pdf.length);
   const read=vi.spyOn(s.storage,'read');
   if(mode==='blank')scenario='blank-file';
   await root.query(`INSERT INTO resources(resource_id,user_id,file_name,mime_type,size_bytes,object_key,object_version,storage_driver,storage_bucket,status)
    VALUES($1,$2,$4,$5,100,$6,'oss-version:r1','aliyun-oss',$3,'ready')`,[resourceId,s.scope.userId,testOssConfig.bucket,fileName,mimeType,objectKey]);
   const suppliedText=mode.endsWith('prefilled')?'Supplied text':'';
   const asset=await apiAssets.createContentAsset(s.scope,{title:'文档',assetKind:'file',sourceKind:'home_upload',parts:{raw:suppliedText},resourceRefs:mode==='attach'||mode==='legacy'?[]:[ref]},randomUUID());
   if(mode==='attach'||mode==='legacy'){
    if(mode==='legacy')await root.query('UPDATE content_assets SET initial_outline_pending=DEFAULT WHERE content_asset_id=$1',[asset.contentAssetId]);
    await apiAssets.updateContentAsset(s.scope,asset.contentAssetId,{resourceRefs:[ref]},asset.etag,randomUUID());
   }
   const tasks=async(kind:string)=>(await root.query<{id:string}>('SELECT id FROM tasks WHERE user_id=$1 AND kind=$2',[s.scope.userId,kind])).rows;
   const queued=await tasks(shared?'file-document.parse':'content-asset.extract-original');
   const outline=()=>apiAssets.contentAssetPart(s.scope,asset.contentAssetId,'outline');
   if(mode==='unsupported'){
    expect(queued).toEqual([]);
    return;
   }
   expect(await outline()).toMatchObject({status:'idle'});
   expect(queued).toHaveLength(1);
   expect(await tasks('content-asset.initial-outline')).toEqual([]);
   expect(await tasks('kb.content-asset-index')).toEqual([]);
   if(mode==='replaced') beforeAsyncReply=async()=>{
    await apiAssets.updateContentAsset(s.scope,asset.contentAssetId,{resourceRefs:[]},asset.etag,randomUUID());
   };
   if(mode==='edited') beforeAsyncReply=async()=>{
    await apiAssets.updateContentAsset(s.scope,asset.contentAssetId,{parts:{raw:'用户自己写入的正文'}},asset.etag,randomUUID());
   };
   const outcome=await s.run(await s.attempt(queued[0]!.id),engine);
   if(mode==='blank'){
    expect(outcome).toMatchObject({code:'DOCUMENT_EXTRACTION_EMPTY_TEXT'});
    const detail=await apiAssets.getContentAsset(s.scope,asset.contentAssetId);
    expect(detail.contentStatus).toBe('failed');
    expect(detail.parts.raw?.contentMarkdown).toBe('');
    expect(await tasks('content-asset.initial-outline')).toEqual([]);
    expect(await tasks('kb.content-asset-index')).toEqual([]);
    return;
   }
   expect(outcome).toBeUndefined();
   expect((await s.task(queued[0]!.id)).state).toBe('succeeded');
   expect(postCount).toBe(1);
   expect(requests[0]!.config).toEqual({ocr_enabled:fileName.endsWith('.pdf'),export_images:false});
   expect(read).toHaveBeenCalledExactlyOnceWith(objectKey,undefined,'oss-version:r1');
   expect(errors).toEqual([]);
   const detail=await apiAssets.getContentAsset(s.scope,asset.contentAssetId);
   const raw=detail.parts.raw!.contentMarkdown;
   expect(await outline()).toMatchObject({status:'idle',taskId:null,contentMarkdown:''});
   if(mode==='replaced'){expect(raw).toBe('');expect(await tasks('content-asset.initial-outline')).toEqual([]);expect(await tasks('kb.content-asset-index')).toEqual([]);return;}
   if(mode==='edited'){expect(raw).toBe('用户自己写入的正文');expect(await tasks('content-asset.initial-outline')).toEqual([]);expect(await tasks('kb.content-asset-index')).toHaveLength(shared?0:1);return;}
   expect(raw).toContain('Native body');expect(raw).not.toContain('<KBIMAGE');
   expect(detail.contentStatus).toBe('ready');
   if(shared){
    const {rows:[body]}=await root.query(`SELECT p.content_markdown,p.file_document_id,d.summary_markdown FROM content_asset_parts p
      JOIN file_documents d ON d.id=p.file_document_id WHERE p.content_asset_id=$1 AND p.part='raw'`,[asset.contentAssetId]);
    expect(body).toMatchObject({content_markdown:'',file_document_id:expect.any(String),summary_markdown:expect.any(String)});
    expect(await tasks('kb.content-asset-index')).toEqual([]);
   }else expect((await root.query(`SELECT source_revision FROM kb_content_asset_hybrid_builds WHERE source_id=$1`,[asset.contentAssetId])).rows)
    .toEqual([{source_revision:detail.parts.raw!.partRevisionId}]);
   expect(await tasks('content-asset.initial-outline')).toEqual([]);
   const {rows:[completion]}=await root.query('SELECT initial_outline_pending FROM content_assets WHERE content_asset_id=$1',[asset.contentAssetId]);
   expect(completion!.initial_outline_pending).toBe(false);
   expect(errors).toEqual([]);
  }finally{await files.close();await s.close();}
 });
 it('publishes lightweight originals without asking ACK to start, and admits a complex PDF on fallback',async()=>{
  const s=await setup('async','success',false,true,{
   PROCESSING_NODE_DOCUMENT_ACK_ENABLED:'true',PROCESSING_NODES_CLOUD_CONTROL_ENABLED:'true',
   PROCESSING_NODE_DOCUMENT_ACK_REGION_ID:'cn-beijing',
   PROCESSING_NODE_DOCUMENT_ACK_CLUSTER_ID:'c'+randomUUID().replaceAll('-',''),
   PROCESSING_NODE_DOCUMENT_ACK_POOL_ID:'np'+randomUUID().replaceAll('-',''),
   PROCESSING_NODE_DOCUMENT_ACK_ENDPOINTS:'http://docling-cpu.ns-applications.svc.cluster.local:8000,http://docling-cpu-elastic.ns-applications.svc.cluster.local:8000',
  });
  const assets=new ContentAssetService(s.workerPool,'',s.workerConfig);
  const files=new AssetFileExtractionJobs(s.workerPool,s.workerConfig,s.storage,assets);
  const engine=createTestTaskEngine(s.workerPool,120000,{fileExtraction:files});
  const cloud={
   describe:async()=>({state:'active' as const,desiredSize:0 as const,totalNodes:0}),
   setDesiredSize:vi.fn(async()=>undefined),
  };
  const coordinator=createWorkerAckPools(s.workerPool,s.workerConfig,undefined,{documentAckNodePool:cloud}).document!;
  const paragraph='BT /F1 12 Tf 72 720 Td (Owned native text) Tj ET';
  async function upload(fileName:string,mimeType:string,bytes:Buffer) {
   const resourceId=randomUUID();
   const stored=await s.storage.put(resourceId,Readable.from([bytes]),mimeType,bytes.length);
   await root.query('INSERT INTO resources(resource_id,user_id,file_name,mime_type,size_bytes,object_key,object_version,storage_driver,status)' +
     " VALUES($1,$2,$3,$4,$5,$1,$6,'local','ready')",[resourceId,s.scope.userId,fileName,mimeType,bytes.length,stored.version]);
   const created=await s.api.inject({method:'POST',url:'/api/v1/content-assets',
    headers:{...fixtureScopeHeaders(s.bearer),'x-idempotency-key':randomUUID()},
    payload:{sourceKind:'home_upload',title:fileName,assetKind:'file',parts:{raw:''},resourceRefs:[{resourceId,usage:'original'}]}});
   expect(created.statusCode,created.body).toBe(200);
   const {contentAssetId:assetId}=created.json().data as {contentAssetId:string};
   const {rows:[task]}=await root.query('SELECT id,pending_document_node_id FROM tasks WHERE user_id=$1 AND kind=$2 ORDER BY created_at DESC LIMIT 1',
    [s.scope.userId,'content-asset.extract-original']);
   expect(task?.pending_document_node_id).toBeNull();
   return {assetId,taskId:task!.id as string};
  }
  try{
   const simple=await upload('simple.pdf','application/pdf',samplePdf([paragraph]));
   const markdown=await upload('source.md','text/markdown',Buffer.from('# 原始正文\n'));
   const complex=await upload('complex.pdf','application/pdf',samplePdf([paragraph+' 60 650 300 20 re S']));
   await coordinator.collect();
   expect(cloud.setDesiredSize).not.toHaveBeenCalled();
   for (const [fixture,content] of [[simple,'Owned native text'],[markdown,'# 原始正文']] as const) {
    await withColdPdfWorker(async()=>s.run(await s.attempt(fixture.taskId),engine));
    const task=await s.task(fixture.taskId);
    expect(task.state).toBe('succeeded');
    expect(decodeDocumentReference(task.external_reference)).toMatchObject({phase:'complete',local:true});
    expect((await root.query('SELECT 1 FROM processing_node_assignments WHERE request_id LIKE $1',[fixture.taskId+':parse:%'])).rowCount).toBe(0);
    expect((await root.query('SELECT 1 FROM document_parse_callbacks WHERE task_id=$1',[fixture.taskId])).rowCount).toBe(0);
    const asset=await new ContentAssetService(s.apiPool,s.apiConfig.appTokenSecret!,s.apiConfig)
      .getContentAsset(s.scope,fixture.assetId);
    expect(asset.parts.raw?.contentMarkdown).toContain(content);
    expect(asset.contentStatus).toBe('ready');
   }
   expect(postCount).toBe(0);
   await s.run(await s.attempt(complex.taskId),engine);
   expect(await s.task(complex.taskId)).toMatchObject({state:'waiting_external',
    pending_document_node_id:s.workerConfig.processingNodes.documentAck!.queueId});
   await coordinator.collect();
   expect(cloud.setDesiredSize).toHaveBeenCalledTimes(1);
   expect(cloud.setDesiredSize).toHaveBeenCalledWith(1,undefined);
  }finally{await files.close();await s.close();}
 },15000);
 it('scales a single Docling pool for backlog and settles work at each original endpoint',async()=>{
  const firstOrigin='http://docling-cpu.ns-applications.svc.cluster.local:8000';
  const secondOrigin='http://docling-cpu-elastic.ns-applications.svc.cluster.local:8000';
  const asrOrigin='http://funasr-cpu.ns-applications.svc.cluster.local:8000';
  const clusterId='c'+randomUUID().replaceAll('-','');
  const poolId='np'+randomUUID().replaceAll('-','');
  const resizes:AckNodePoolSize[]=[];
  let clock=Date.now();
  let desired:AckNodePoolSize=0, actual:AckNodePoolSize=0;
  const cloud={
   async describe(){return {state:'active',desiredSize:desired,totalNodes:actual};},
   async setDesiredSize(value:AckNodePoolSize){resizes.push(value);desired=value;},
  };
  const audioCloud={
   describe:vi.fn(async()=>({state:'active',desiredSize:0 as const,totalNodes:0})),
   setDesiredSize:vi.fn(async()=>undefined),
  };
  const ready=new Set<string>();
  const fetchLocal=globalThis.fetch;
  const owners=new Map<string,string>();
  const access:{path:string;method?:string;origin:string}[]=[];
  const routing=vi.spyOn(globalThis,'fetch').mockImplementation(async(input,init)=>{
   const url=new URL(input instanceof Request?input.url:String(input));
   if(url.origin!==firstOrigin&&url.origin!==secondOrigin)return fetchLocal(input,init);
   if(url.pathname==='/ready')return new Response(null,{status:ready.has(url.origin)?200:503});
   const jobId=/^\/jobs\/([^/]+)/u.exec(url.pathname)?.[1];
   if(jobId&&init?.method!=='PUT')expect(owners.get(jobId)).toBe(url.origin);
   access.push({path:url.pathname,method:init?.method,origin:url.origin});
   const response=await fetchLocal(new URL(url.pathname+url.search,baseUrl),init);
   if((url.pathname==='/extract-async'||init?.method==='PUT')&&response.status===202)owners.set((await response.clone().json()).job_id,url.origin);
   return response;
  });
  try{
   const s=await setup('async','pending',false,true,{
    PROCESSING_NODE_DOCUMENT_ACK_ENABLED:'true',PROCESSING_NODES_CLOUD_CONTROL_ENABLED:'true',
    PROCESSING_NODE_DOCUMENT_ACK_REGION_ID:'cn-beijing',PROCESSING_NODE_DOCUMENT_ACK_CLUSTER_ID:clusterId,
    PROCESSING_NODE_DOCUMENT_ACK_POOL_ID:poolId,PROCESSING_NODE_DOCUMENT_ACK_ENDPOINTS:firstOrigin+','+secondOrigin,
    PROCESSING_NODE_DOCUMENT_ACK_NODE_STARTUP_ESTIMATE_SECONDS:'60',PROCESSING_NODE_DOCUMENT_ACK_IDLE_SECONDS:'1',
    FUNASR_COMPUTE_PROVIDER:'ack-cpu',FUNASR_ACK_SCALING_ENABLED:'true',FUNASR_ACK_REGION_ID:'cn-beijing',
    FUNASR_ACK_CLUSTER_ID:clusterId,FUNASR_ACK_NODE_POOL_ID:'np'+randomUUID().replaceAll('-',''),FUNASR_ACK_BASE_URL:asrOrigin,
    FUNASR_COMPUTE_CALLBACK_ORIGIN:'http://api.internal.test',FUNASR_CALLBACK_SECRET:'callback-test-secret'.repeat(2),
    FUNASR_API_TOKEN:'fixture-token',
   });
   const readObject=localArtifactReader(s);
   try{
    const ack=s.workerConfig.processingNodes.documentAck!;
    const store=new DocumentAckNodePoolStore(s.workerPool,ack);
    const status=new ComputeStatusCache(s.prefix,redis,'document-parser');
    const deps={documentAckNodePool:cloud,ackNodePool:audioCloud,ackNow:()=>clock,cache:redis};
    const pools=createWorkerAckPools(s.workerPool,s.workerConfig,undefined,deps);
    const replica=createWorkerAckPools(s.workerPool,s.workerConfig,undefined,deps).document!;
    const coordinator=pools.document!;
    const createOwned=ownedAckCsv(s);
    const add=async()=>(await createOwned()).jobId;
    const current=async(id:string)=>decodeDocumentReference((await s.task(id)).external_reference)!;

    const first=await add();
    await Promise.all([coordinator.collect(),replica.collect(),pools.audio!.coordinator.collect()]);
    expect(resizes).toEqual([1]);
    expect(audioCloud.setDesiredSize).not.toHaveBeenCalled();
    actual=1;
    await s.runDue(first);
    expect((await s.task(first)).pending_document_node_id).toBe(ack.queueId);
    expect(postCount).toBe(0);

    // On one node either Pod may be scheduled first.
    ready.add(secondOrigin);
    await coordinator.collect();
    await s.runDue(first);
    expect(owners.get((await current(first)).jobId!)).toBe(secondOrigin);
    expect((await status.read())?.submissionSlots).toBe(2);
    const waiting=await add();
    await coordinator.collect();
    expect(resizes).toEqual([1]);

    const more=await Promise.all(Array.from({length:7},add));
    await Promise.all([coordinator.collect(),replica.collect()]);
    expect(resizes).toEqual([1,2]);
    await coordinator.collect();
    expect((await status.read())?.nodes).toEqual({actual:1,desired:2});
    expect((await status.read())?.submissionSlots).toBe(2);

    // The first machine still has a free slot while the second is unallocated.
    const {rows:[oldest]}=await root.query(
     'SELECT id FROM tasks WHERE pending_document_node_id=$1 ORDER BY created_at,id LIMIT 1',[ack.queueId]);
    const second=oldest.id as string;
    await s.runDue(second);
    expect(owners.get((await current(second)).jobId!)).toBe(secondOrigin);
    const backlog=[waiting,...more].filter(id=>id!==second);
    expect(await store.counts()).toEqual({active:2,queued:7});

    actual=2;
    ready.add(firstOrigin);
    await coordinator.collect();
    expect((await status.read())?.submissionSlots).toBe(4);
    await Promise.all(backlog.map(id=>s.runDue(id)));
    // Contenders among the first two queued jobs may defer if they lose the pool lock.
    for(const id of backlog)if(postCount<4)await s.runDue(id);
    expect([...owners.values()].sort()).toEqual([firstOrigin,firstOrigin,secondOrigin,secondOrigin].sort());
    const submitted=[];
    for(const id of backlog)if((await s.task(id)).external_state==='submitted')submitted.push(id);
    expect(submitted).toHaveLength(2);
    const [cancelled,retrieved]=submitted as [string,string];
    const cancel=(id:string)=>new TaskService(s.apiPool,s.apiConfig.appTokenSecret!).mutate(s.scope,id,'cancel',randomUUID(),{});
    const cancelledRemote=(await current(cancelled)).jobId!;
    await cancel(cancelled);
    await s.runDue(cancelled);
    expect((await s.task(cancelled)).state).toBe('cancelled');
    expect(access).toContainEqual({path:'/jobs/'+cancelledRemote,method:'DELETE',origin:firstOrigin});
    for(const id of backlog)if(id!==cancelled&&id!==retrieved)await cancel(id);
    await s.completeRemote(first);
    await s.completeRemote(second);
    await coordinator.collect();
    clock+=1100;
    await replica.collect();
    expect(resizes).toEqual([1,2]);

    hold=false;
    const retrievedRemote=(await current(retrieved)).jobId!;
    await s.runDue(retrieved);
    expect((await s.task(retrieved)).state).toBe('succeeded');
    expect(access).toContainEqual({path:'/jobs/'+retrievedRemote+'/result',method:'GET',origin:firstOrigin});
    await replica.collect();
    clock+=1100;
    await coordinator.collect();
    expect(resizes).toEqual([1,2,0]);
    actual=0;
    await replica.collect();
    expect((await status.read())?.state).toBe('standby');
    expect(await store.counts()).toEqual({active:0,queued:0});
    expect(errors).toEqual([]);
   }finally{readObject.mockRestore();await s.close();}
  }finally{routing.mockRestore();}
 },25_000);
 it('releases idle physical members while the original job is unreachable and provisions replacement capacity for new demand',async()=>{
  const origins=Array.from({length:3},(_,index)=>`http://docling-cpu-${index}.docling-cpu-headless.ns-applications.svc.cluster.local:8000`);
  let clock=Date.now(),desired:AckNodePoolSize=3,actual:AckNodePoolSize=3;
  let members=origins.map((origin,index)=>({origin,instanceId:'i-original'+index,nodeName:'node-'+index,
   podUid:randomUUID(),createdAt:clock-600_000}));
  const original=[...members],ready=new Set(origins);
  const resizes:AckNodePoolSize[]=[],removals:string[][]=[];
  const fetchLocal=globalThis.fetch;
  const routing=vi.spyOn(globalThis,'fetch').mockImplementation(async(input,init)=>{
   const url=new URL(input instanceof Request?input.url:String(input));
   if(!origins.includes(url.origin))return fetchLocal(input,init);
   const member=members.find(entry=>entry.origin===url.origin);
   if(!member||!ready.has(url.origin))throw new TypeError('Fixture node unreachable');
   if(url.pathname==='/ready')return Response.json({pod_uid:member.podUid,node_name:member.nodeName});
   expect(new Headers(init?.headers).get('X-Docling-Pod-UID')).toBe(member.podUid);
   return fetchLocal(new URL(url.pathname+url.search,baseUrl),init);
  });
  const s=await setup('async','pending',false,true,{
   PROCESSING_NODE_DOCUMENT_ACK_ENABLED:'true',PROCESSING_NODES_CLOUD_CONTROL_ENABLED:'true',
   PROCESSING_NODE_DOCUMENT_ACK_REGION_ID:'cn-beijing',
   PROCESSING_NODE_DOCUMENT_ACK_CLUSTER_ID:'c'+randomUUID().replaceAll('-',''),
   PROCESSING_NODE_DOCUMENT_ACK_POOL_ID:'np'+randomUUID().replaceAll('-',''),
   PROCESSING_NODE_DOCUMENT_ACK_ENDPOINTS:origins.join(','),
   PROCESSING_NODE_DOCUMENT_ACK_CONCURRENCY:'1',
  });
  const readObject=localArtifactReader(s);
  const ack=s.workerConfig.processingNodes.documentAck!;
  const store=new DocumentAckNodePoolStore(s.workerPool,ack);
  let listUnavailable=false;
  const cloud={
   describe:async()=>({state:'active',desiredSize:desired,totalNodes:actual}),
   listNodes:async()=>{if(listUnavailable)throw new Error('ACK list interrupted');return members;},
   setDesiredSize:async(size:AckNodePoolSize)=>{resizes.push(size);desired=size;},
   removeNodes:async(ids:string[])=>{
    removals.push(ids);
    expect((await store.read()).documentRemoval?.map(target=>target.instanceId)).toEqual(ids);
    expect(store.readyEndpoints(await store.read())).toEqual([]);
    desired=(actual-ids.length) as AckNodePoolSize;
   },
  };
  const deps={documentAckNodePool:cloud,ackNow:()=>clock};
  const coordinator=createWorkerAckPools(s.workerPool,s.workerConfig,undefined,deps).document!;
  const create=ownedAckCsv(s);
  const assignment=async(taskId:string)=>(await root.query('SELECT snapshot,settled,settled_at FROM processing_node_assignments WHERE request_id LIKE $1',
   [taskId+':parse:%'])).rows[0];
  try{
   await coordinator.collect();
   listUnavailable=true;
   await coordinator.collect();
   expect(store.readyEndpoints(await store.read()).map(endpoint=>endpoint.binding?.instanceId)).toEqual(original.map(node=>node.instanceId));
   listUnavailable=false;
   const tasks=[];
   for(const node of original){
    const {jobId}=await create();
    tasks.push(jobId);
    await s.runDue(jobId);
    expect(await assignment(jobId)).toMatchObject({settled:false,snapshot:{ackBinding:{instanceId:node.instanceId,nodeName:node.nodeName,podUid:node.podUid}}});
   }
   ready.delete(origins[0]!);
   await s.completeRemote(tasks[1]!);
   await s.completeRemote(tasks[2]!);
   expect(await store.counts()).toEqual({active:1,queued:0});
   const firstSettled=(await assignment(tasks[1]!))!.settled_at.getTime();
   const lastSettled=(await assignment(tasks[2]!))!.settled_at.getTime();
   clock=firstSettled+99_999;
   await coordinator.collect();
   expect(removals).toEqual([]);
   clock=lastSettled+100_001;
   await coordinator.collect();
   expect(removals).toEqual([[original[1]!.instanceId,original[2]!.instanceId]]);
   expect((await assignment(tasks[0]!))?.settled).toBe(false);

   // Demand during the cloud operation cannot be assigned to either draining instance.
   const {jobId:next}=await create();
   await s.runDue(next);
   expect(await assignment(next)).toBeUndefined();
   expect((await s.task(next)).state).toBe('waiting_external');
   await createWorkerAckPools(s.workerPool,s.workerConfig,undefined,deps).document!.collect();
   expect(resizes).toEqual([]);
   members=[original[0]!];
   actual=1;
   await coordinator.collect();
   expect(resizes).toEqual([2]);
   expect((await store.read()).documentRemoval).toBeUndefined();

   // The original pool is older than its startup budget. The newly allocated
   // member still receives a full readiness window based on its ECS creation.
   clock+=ack.startupSeconds*1000;
   const replacement={...original[1]!,instanceId:'i-replacement',nodeName:'node-replacement',podUid:randomUUID(),createdAt:clock};
   ready.delete(replacement.origin);
   members.push(replacement);
   actual=2;
   await coordinator.collect();
   expect(await store.read()).toMatchObject({startupTimedOut:false,readyAt:null});
   clock+=1000;
   ready.add(replacement.origin);
   await coordinator.collect();
   expect(await store.read()).toMatchObject({startupTimedOut:false,maxConcurrency:1});
   await s.runDue(next);
   expect(await assignment(next)).toMatchObject({settled:false,snapshot:{ackBinding:{instanceId:'i-replacement',podUid:replacement.podUid}}});
   await s.completeRemote(next);
   expect((await assignment(tasks[0]!))?.settled).toBe(false);
   await s.completeRemote(tasks[0]!);
   expect(await store.counts()).toEqual({active:0,queued:0});
   await coordinator.collect();
   clock+=150_001;
   await coordinator.collect();
   expect(resizes).toEqual([2,0]);
   actual=0;members=[];
   await coordinator.collect();
   expect((await store.read()).startedAt).toBeNull();
  }finally{readObject.mockRestore();routing.mockRestore();await s.close();}
 },25_000);
 it('expands a single pool across five StatefulSet Pod addresses and keeps the original job owner',async()=>{
  const origins=Array.from({length:5},(_,index)=>
   `http://docling-cpu-${index}.docling-cpu-headless.ns-applications.svc.cluster.local:8000`);
  const lastOrigin=origins[4]!;
  const ready=new Set<string>();
  const owners=new Map<string,string>();
  const access:{path:string;method?:string;origin:string}[]=[];
  const fetchLocal=globalThis.fetch;
  const routing=vi.spyOn(globalThis,'fetch').mockImplementation(async(input,init)=>{
   const url=new URL(input instanceof Request?input.url:String(input));
   if(!origins.includes(url.origin))return fetchLocal(input,init);
   if(url.pathname==='/ready')return new Response(null,{status:ready.has(url.origin)?200:503});
   const jobId=/^\/jobs\/([^/]+)/u.exec(url.pathname)?.[1];
   if(jobId&&init?.method!=='PUT')expect(owners.get(jobId)).toBe(url.origin);
   access.push({path:url.pathname,method:init?.method,origin:url.origin});
   const response=await fetchLocal(new URL(url.pathname+url.search,baseUrl),init);
   if((url.pathname==='/extract-async'||init?.method==='PUT')&&response.status===202)owners.set((await response.clone().json()).job_id,url.origin);
   return response;
  });
  try{
  const s=await setup('async','pending',false,true,{
   PROCESSING_NODE_DOCUMENT_ACK_ENABLED:'true',PROCESSING_NODES_CLOUD_CONTROL_ENABLED:'true',
   PROCESSING_NODE_DOCUMENT_ACK_REGION_ID:'cn-beijing',
   PROCESSING_NODE_DOCUMENT_ACK_CLUSTER_ID:'c'+randomUUID().replaceAll('-',''),
   PROCESSING_NODE_DOCUMENT_ACK_POOL_ID:'np'+randomUUID().replaceAll('-',''),
   PROCESSING_NODE_DOCUMENT_ACK_ENDPOINTS:origins.join(','),
   PROCESSING_NODE_DOCUMENT_ACK_NODE_STARTUP_ESTIMATE_SECONDS:'10',
   PROCESSING_NODE_DOCUMENT_ACK_ELASTIC_MIN_SAVINGS_SECONDS:'1',
   PROCESSING_NODE_DOCUMENT_ACK_IDLE_SECONDS:'1',
  });
  const readObject=localArtifactReader(s);
  const resizes:AckNodePoolSize[]=[];
  let desired:AckNodePoolSize=0,actual:AckNodePoolSize=0,clock=Date.now();
  const cloud={
   async describe(){return {state:'active',desiredSize:desired,totalNodes:actual};},
   async setDesiredSize(value:AckNodePoolSize){resizes.push(value);desired=value;},
  };
  const ack=s.workerConfig.processingNodes.documentAck!;
  const store=new DocumentAckNodePoolStore(s.workerPool,ack);
  const status=new ComputeStatusCache(s.prefix,redis,'document-parser');
  const coordinator=createWorkerAckPools(s.workerPool,s.workerConfig,undefined,{
   documentAckNodePool:cloud,ackNow:()=>clock,cache:redis,
  }).document!;
  const owned=ownedAckCsv(s);
  const add=async()=>(await owned()).jobId;
  const current=async(id:string)=>decodeDocumentReference((await s.task(id)).external_reference)!;
  const cancel=(id:string)=>new TaskService(s.apiPool,s.apiConfig.appTokenSecret!).mutate(s.scope,id,'cancel',randomUUID(),{});
  try{
   const first=await add();
   await coordinator.collect();
   expect(resizes).toEqual([1]);
   // A parallel StatefulSet can schedule any ordinal first.
   actual=1;
   ready.add(lastOrigin);
   await coordinator.collect();
   await s.runDue(first);
   const firstRemote=(await current(first)).jobId!;
   expect(firstRemote).toBeTypeOf('string');
   expect(owners.get(firstRemote)).toBe(lastOrigin);
   const backlog=await Promise.all(Array.from({length:18},add));
   await coordinator.collect();
   expect(resizes).toEqual([1,2]);
   for(const count of [2,3,4,5] as const){
    await coordinator.collect();
    expect((await status.read())?.submissionSlots).toBe((count-1)*2);
    actual=count;
    ready.add(origins[count-2]!);
    await coordinator.collect();
    expect((await status.read())?.submissionSlots).toBe(count*2);
    expect(resizes).toEqual(Array.from({length:Math.min(count+1,5)},(_,i)=>i+1));
   }
   await coordinator.collect();
   expect(resizes).toEqual([1,2,3,4,5]);
   const {rows:waiting}=await root.query<{id:string}>(
    'SELECT id FROM tasks WHERE pending_document_node_id=$1 ORDER BY created_at,id LIMIT 9',[ack.queueId]);
   const submitted=waiting.map(row=>row.id);
   expect(submitted).toHaveLength(9);
   for(const id of submitted)await s.runDue(id);
   expect([...owners.values()].sort()).toEqual(origins.flatMap(origin=>[origin,origin]).sort());
   for(const id of backlog)if(!submitted.includes(id))await cancel(id);
   hold=false;
   await s.runDue(first);
   expect((await s.task(first)).state).toBe('succeeded');
   expect(access).toContainEqual({path:'/jobs/'+firstRemote+'/result',method:'GET',origin:lastOrigin});
   for(const id of submitted)await s.completeRemote(id);
   expect(await store.counts()).toEqual({active:0,queued:0});
   await coordinator.collect();
   clock+=1100;
   await coordinator.collect();
   expect(resizes).toEqual([1,2,3,4,5,0]);
   actual=0;ready.clear();
   await coordinator.collect();
   expect((await status.read())?.state).toBe('standby');
   expect(errors).toEqual([]);
  }finally{readObject.mockRestore();await s.close();}
  }finally{routing.mockRestore();}
 },45_000);
 it('reconciles a drained deployment-managed ACK capacity change without losing receipts', async () => {
  const s = await setup('async', 'success', false, true, {
   PROCESSING_NODE_DOCUMENT_ACK_ENABLED: 'true',
   PROCESSING_NODES_CLOUD_CONTROL_ENABLED: 'true',
   PROCESSING_NODE_DOCUMENT_ACK_REGION_ID: 'cn-beijing',
   PROCESSING_NODE_DOCUMENT_ACK_CLUSTER_ID: 'c' + randomUUID().replaceAll('-', ''),
   PROCESSING_NODE_DOCUMENT_ACK_POOL_ID: 'np' + randomUUID().replaceAll('-', ''),
   PROCESSING_NODE_DOCUMENT_ACK_ENDPOINTS: 'http://docling-cpu.ns-applications.svc.cluster.local:8000,http://docling-cpu-elastic.ns-applications.svc.cluster.local:8000',
   PROCESSING_NODE_DOCUMENT_ACK_CONCURRENCY: '2',
  });
  const ack = s.workerConfig.processingNodes.documentAck!;
  const nextConfig = { ...s.workerConfig, processingNodes: { ...s.workerConfig.processingNodes, documentAck: { ...ack, concurrency: 4 } } };
  const previous = new ProcessingNodes(s.workerPool, s.workerConfig);
  const next = new ProcessingNodes(s.workerPool, nextConfig);
  const changedIdle = new ProcessingNodes(s.workerPool, {
   ...nextConfig, processingNodes: { ...nextConfig.processingNodes, documentAck: { ...ack, concurrency: 4, idleSeconds: ack.idleSeconds + 1 } },
  });
  try {
   const oldNode = previous.ackDocumentNode()!;
   const oldState = (await previous.runtime(oldNode, false)).machine.state;
   const completed = 'a'.repeat(64), fingerprint = 'b'.repeat(64), owner = randomUUID();
   await oldState.register(completed, owner, fingerprint);
   expect(await oldState.claim(completed, owner)).toBe(true);
   await oldState.finish(completed, owner, fingerprint, 'succeeded');

   const assigned = 'trial:' + randomUUID();
   await previous.bind(assigned, 'document', { nodeId: oldNode.id });
   await expect(next.prepareDocumentAckCapacity()).rejects.toMatchObject({ code: 'PROCESSING_NODE_NOT_DRAINED' });
   expect(await oldState.requestOutcome(completed)).toBe('succeeded');
   await previous.settle(assigned);

   const busyReceipt = 'c'.repeat(64);
   await oldState.register(busyReceipt, owner, fingerprint);
   expect(await oldState.claim(busyReceipt, owner)).toBe(true);
   await expect(next.prepareDocumentAckCapacity()).rejects.toMatchObject({ code: 'DOCUMENT_PARSER_BUSY' });
   await oldState.finish(busyReceipt, owner, fingerprint, 'succeeded');

   await next.prepareDocumentAckCapacity();
   const state = (await next.runtime(next.ackDocumentNode()!, false)).machine.state;
   await expect(oldState.status()).rejects.toMatchObject({ code: 'DOCUMENT_PARSER_CONFIG_MISMATCH' });
   expect(await state.requestOutcome(completed)).toBe('succeeded');

   const ids = ['1', '2', '3', '4', '5'].map(value => value.repeat(64));
   for (const id of ids) await state.register(id, owner, fingerprint);
   for (const id of ids.slice(0, 4)) expect(await state.claim(id, owner)).toBe(true);
   expect(await state.claim(ids[4]!, owner)).toBe(false);
   await next.prepareDocumentAckCapacity(); // A matching configuration may start with live work.
   await state.finish(ids[0]!, owner, fingerprint, 'succeeded');
   expect(await state.claim(ids[4]!, owner)).toBe(true);
   for (const id of ids.slice(1)) await state.finish(id, owner, fingerprint, 'succeeded');

   await expect(changedIdle.prepareDocumentAckCapacity()).rejects.toMatchObject({ code: 'DOCUMENT_PARSER_CONFIG_MISMATCH' });
   expect(await state.requestOutcome(completed)).toBe('succeeded');
  } finally {
   await Promise.all([previous.close(), next.close(), changedIdle.close()]);
   await s.close();
  }
 });
 it('routes an Admin trial to the ready endpoint before it submits the request',async()=>{
  const first='http://docling-cpu.ns-applications.svc.cluster.local:8000';
  const second='http://docling-cpu-elastic.ns-applications.svc.cluster.local:8000';
  const s=await setup('async','success',false,true,{
   PROCESSING_NODE_DOCUMENT_ACK_ENABLED:'true',PROCESSING_NODES_CLOUD_CONTROL_ENABLED:'true',
   PROCESSING_NODE_DOCUMENT_ACK_REGION_ID:'cn-beijing',
   PROCESSING_NODE_DOCUMENT_ACK_CLUSTER_ID:'c'+randomUUID().replaceAll('-',''),
   PROCESSING_NODE_DOCUMENT_ACK_POOL_ID:'np'+randomUUID().replaceAll('-',''),
   PROCESSING_NODE_DOCUMENT_ACK_ENDPOINTS:first+','+second,
  });
  const fetchLocal=globalThis.fetch;
  const routing=vi.spyOn(globalThis,'fetch').mockImplementation(async(input,init)=>{
   const url=new URL(input instanceof Request?input.url:String(input));
   if((url.origin===first||url.origin===second)&&url.pathname==='/ready')
    return new Response(null,{status:url.origin===second?200:503});
   return fetchLocal(input,init);
  });
  const nodes=new ProcessingNodes(s.workerPool,s.workerConfig);
  try{
   const cloud={describe:async()=>({state:'active',desiredSize:1 as const,totalNodes:1}),setDesiredSize:async()=>undefined};
   await createWorkerAckPools(s.workerPool,s.workerConfig,undefined,{documentAckNodePool:cloud}).document!.collect();
   const ack=s.workerConfig.processingNodes.documentAck!;
   const requestId='trial:'+randomUUID();
   await nodes.withNode('document',{requestId,fingerprint:'a'.repeat(64),nodeId:ack.endpoints[0].nodeId},async(context,node)=>{
    expect(context.baseUrl).toBe(second);
    expect(node.id).toBe(ack.endpoints[1].nodeId);
    return {digest:'b'.repeat(64),bytes:0};
   });
   const assignment=await root.query('SELECT node_id,started,settled FROM processing_node_assignments WHERE request_id=$1',[requestId]);
   expect(assignment.rows).toEqual([{node_id:ack.endpoints[1].nodeId,started:true,settled:true}]);
  }finally{routing.mockRestore();await nodes.close();await s.close();}
 });
 it.each([1,2])('waits for parser queue capacity without spending retries (concurrency=%i)',async concurrency=>{
  const s=await setup('async','pending',false,false,{PROCESSING_NODE_MAX_PENDING:'1'});
  try{
   await root.query("UPDATE processing_nodes SET config=jsonb_set(config,'{concurrency}',to_jsonb($2::int)) WHERE id=$1",[s.nodeId,concurrency]);
   const create=async()=>(await s.start(baseUrl+'/source.pdf?fixture='+randomUUID())).jobId;
   const running:string[]=[];
   for(let slot=0;slot<concurrency;slot++){
    const id=await create();
    await s.run(await s.attempt(id));
    expect(await s.task(id)).toMatchObject({state:'waiting_external',external_state:'submitted'});
    running.push(id);
   }
   const queued=await create();
   await s.run(await s.attempt(queued));
   expect(await s.task(queued)).toMatchObject({state:'waiting_external',external_state:'none'});
   expect(await pendingDelay(queued)).toBe(1000);
   expect(await redis.zcard(s.nodePrefix+':waiting')).toBe(1);

   const overflow=await create();
   const {max_attempts:maxAttempts}=await s.task(overflow);
   for(let delivery=0;delivery<=maxAttempts;delivery++){
    await s.runDue(overflow);
    const waiting=await s.task(overflow);
    expect(waiting).toMatchObject({state:'waiting_external',lease_owner:null,external_state:'none'});
    expect(waiting.attempt_no-waiting.resume_count).toBe(1);
   }
   expect(await pendingDelay(overflow)).toBe(10_000);
   expect(postCount).toBe(concurrency);

   await s.completeRemote(running[0]!);
   await s.runDue(queued);
   expect(await s.task(queued)).toMatchObject({state:'waiting_external',external_state:'submitted'});
   await s.completeRemote(queued);
   await s.runDue(overflow);
   expect(await s.task(overflow)).toMatchObject({state:'waiting_external',external_state:'submitted'});
   await s.completeRemote(overflow);
   for(const id of running.slice(1))await s.completeRemote(id);
   expect(postCount).toBe(concurrency+2);
   expect(await redis.zcard(s.nodePrefix+':active')).toBe(0);
   expect((await root.query('SELECT count(*)::int AS n FROM processing_node_assignments WHERE node_id=$1 AND NOT settled',[s.nodeId])).rows[0].n).toBe(0);
  }finally{await s.close();}
 });
 it('expires the queue budget without releasing a different active document',async()=>{
  const s=await setup('async','pending');
  try{
   await root.query("UPDATE processing_nodes SET config=jsonb_set(config,'{queueSeconds}','10') WHERE id=$1",[s.nodeId]);
   const [{jobId:active},{jobId:queued}]=await Promise.all([s.start(),s.start()]);
   await s.run(await s.attempt(active));
   await s.run(await s.attempt(queued));
   const bound=decodeDocumentReference((await s.task(queued)).external_reference)!;
   expect(bound.admissionWait).toEqual({reason:'capacity',capacity:bound.startedAt!+10_000});
   await root.query('UPDATE tasks SET external_reference=$2 WHERE id=$1',
    [queued,encodeDocumentReference({...bound,admissionWait:{reason:'capacity',capacity:Date.now()-1}})]);
   await s.runDue(queued);
   expect(await s.task(queued)).toMatchObject({state:'failed',error_code:'DOCUMENT_PARSER_QUEUE_TIMEOUT'});
   expect(await redis.zcard(s.nodePrefix+':waiting')).toBe(0);
   expect(await redis.zcard(s.nodePrefix+':active')).toBe(1);
   await s.completeRemote(active);
  }finally{await s.close();}
 });
 it('defers a burst of 100 documents during ACK cold start',async()=>{
  const s=await setup('async','pending',false,true,{
   PROCESSING_NODE_DOCUMENT_ACK_ENABLED:'true',
   PROCESSING_NODE_DOCUMENT_ACK_REGION_ID:'cn-beijing',
   PROCESSING_NODE_DOCUMENT_ACK_CLUSTER_ID:'c'+randomUUID().replaceAll('-',''),
   PROCESSING_NODE_DOCUMENT_ACK_POOL_ID:'np'+randomUUID().replaceAll('-',''),
   PROCESSING_NODE_DOCUMENT_ACK_ENDPOINTS:'http://docling-cpu.ns-applications.svc.cluster.local:8000,http://docling-cpu-elastic.ns-applications.svc.cluster.local:8000',
  });
  try{
   const jobs:string[]=[];
   const createOwned=ownedAckCsv(s);
   for(let batch=0;batch<10;batch++){
    const accepted=await Promise.all(Array.from({length:10},createOwned));
    jobs.push(...accepted.map(({jobId})=>jobId));
   }
   for(const jobId of jobs)await s.run(await s.attempt(jobId));
   const {rows:[deferred]}=await root.query(`SELECT count(*)::int AS pending,
    count(*) FILTER (WHERE available_at=created_at+interval '1 second')::int AS delayed
    FROM task_outbox WHERE task_id=ANY($1) AND status='pending'`,[jobs]);
   expect(deferred).toEqual({pending:100,delayed:100});
   const ack=s.workerConfig.processingNodes.documentAck!;
   expect(await new DocumentAckNodePoolStore(s.workerPool,ack).counts()).toEqual({active:0,queued:100});
   // A subsequent one-second poll resumes admission without spending another
   // actual execution attempt or creating a second pending outbox intent.
   await root.query('UPDATE tasks SET available_at=now() WHERE id=$1',[jobs[0]]);
   await s.run(await s.attempt(jobs[0]!));
   const resumed=await s.task(jobs[0]!);
   expect(resumed.attempt_no-resumed.resume_count).toBe(1);
   expect(await pendingDelay(jobs[0]!)).toBe(1_000);
   expect((await root.query("SELECT count(*)::int AS n FROM task_outbox WHERE task_id=$1 AND status='pending'",[jobs[0]])).rows[0]?.n).toBe(1);
   expect(sourceReads).toBe(0);
   expect(postCount).toBe(0);
  }finally{await s.close();}
 },25_000);
 it.each(['cancellation','cancellation during retry backoff','startup timeout'] as const)('settles an unsubmitted assignment on a cold ACK node after %s',async outcome=>{
  const origin='http://docling-cpu.ns-applications.svc.cluster.local:8000';
  const fetchLocal=globalThis.fetch;
  let size:AckNodePoolSize=0;
  const resize:AckNodePoolSize[]=[];
  const fakeAck={
   async describe(){return {state:'active',desiredSize:size,totalNodes:size,name:'doc-cpu'};},
   async setDesiredSize(value:AckNodePoolSize){resize.push(value);size=value;},
  };
  const routing=vi.spyOn(globalThis,'fetch').mockImplementation(async(input,init)=>{
   const url=new URL(input instanceof Request?input.url:String(input));
   if(url.origin==='http://docling-cpu-elastic.ns-applications.svc.cluster.local:8000')return new Response(null,{status:503});
   if(url.origin!==origin)return fetchLocal(input,init);
   if(url.pathname==='/ready')return new Response(null,{status:503});
   return fetchLocal(new URL(url.pathname+url.search,baseUrl),init);
  });
  try{
   const s=await setup('async','pending',false,true,{
    PROCESSING_NODE_DOCUMENT_ACK_ENABLED:'true',PROCESSING_NODES_CLOUD_CONTROL_ENABLED:'true',
    PROCESSING_NODE_DOCUMENT_ACK_REGION_ID:'cn-beijing',
    PROCESSING_NODE_DOCUMENT_ACK_CLUSTER_ID:'c'+randomUUID().replaceAll('-',''),
    PROCESSING_NODE_DOCUMENT_ACK_POOL_ID:'np'+randomUUID().replaceAll('-',''),
    PROCESSING_NODE_DOCUMENT_ACK_ENDPOINTS:origin+',http://docling-cpu-elastic.ns-applications.svc.cluster.local:8000',PROCESSING_NODE_DOCUMENT_ACK_IDLE_SECONDS:'1',
   });
   try{
    const ack=s.workerConfig.processingNodes.documentAck!;
    const store=new DocumentAckNodePoolStore(s.workerPool,ack);
    const coordinator=createWorkerAckPools(s.workerPool,s.workerConfig,undefined,{documentAckNodePool:fakeAck,cache:redis}).document!;
    const {jobId}=await ownedAckCsv(s)();
    await coordinator.collect();
    await s.run(await s.attempt(jobId));
    expect(resize).toEqual([1]);
    expect(await s.task(jobId)).toMatchObject({state:'waiting_external',external_state:'none'});
    expect(await pendingDelay(jobId)).toBe(1_000);
    expect(await store.counts()).toEqual({active:0,queued:1});
    expect(await redis.exists(`${s.prefix}:processing-node:{${ack.endpoints[0].nodeId}}:state`)).toBe(0);
    expect(postCount).toBe(0);

    if(outcome!=='startup timeout'){
     if(outcome==='cancellation during retry backoff'){
      await root.query("UPDATE tasks SET state='retry_scheduled', available_at=now()+interval '1 minute' WHERE id=$1",[jobId]);
     }
     await new TaskService(s.apiPool,s.apiConfig.appTokenSecret!).mutate(s.scope,jobId,'cancel',randomUUID(),{});
    }else{
     const bound=decodeDocumentReference((await s.task(jobId)).external_reference)!;
     expect(bound.phase).toBe('bound');
     expect(bound.admissionWait).toEqual({reason:'startup',startup:bound.startedAt!+ack.startupSeconds*1000});
     await root.query('UPDATE tasks SET external_reference=$2 WHERE id=$1',
      [jobId,encodeDocumentReference({...bound,admissionWait:{reason:'startup',startup:Date.now()-1}})]);
    }
    await s.runDue(jobId);
    expect(await s.task(jobId)).toMatchObject(outcome!=='startup timeout'
     ?{state:'cancelled',external_state:'none',error_code:'TASK_CANCELLED'}
     :{state:'failed',external_state:'none',error_code:'DOCUMENT_PARSER_STARTUP_TIMEOUT'});
    expect((await root.query('SELECT settled FROM processing_node_assignments WHERE node_id=$1',[ack.endpoints[0].nodeId])).rows).toEqual([]);
    expect(await store.counts()).toEqual({active:0,queued:0});
    await vi.waitFor(async()=>{
     await coordinator.collect();
     expect(resize).toEqual([1,0]);
    },{timeout:2500,interval:100});
    expect(postCount).toBe(0);
   }finally{await s.close();}
  }finally{routing.mockRestore();}
 },15_000);
 it('runs existing authenticated PDF ingestion end to end and preserves exact KB output/receipts',async()=>{
  const s=await setup('sync');try{
   const created=await s.start(),version=(await root.query('SELECT processing_snapshot FROM rag_ingestion_versions WHERE id=$1',[created.documentVersionId])).rows[0];
   const parser=version.processing_snapshot.parser;expect(parser.sourceResourceId).toBe(created.documentVersionId);expect(parser.parseRunId).toMatch(/^[a-f0-9-]{36}$/);
   expect(await s.run(await s.attempt(created.jobId))).toBeUndefined();expect((await s.task(created.jobId)).state).toBe('succeeded');
   const traceId=(await s.task(created.jobId)).trace_id;expect(traceId).toMatch(/^[a-f0-9-]{36}$/);expect(requests[0]!.traceId).toBe(traceId);
   expect(new URL([...remoteJobs.values()][0]!.callbackUrl).searchParams.get('traceId')).toBe(traceId);
   expect(postCount).toBe(1);expect(sourceReads).toBe(0);expect(requests[0]!.config).toEqual(s.documentApi.parameters);expect(parser).not.toHaveProperty('extraction');
   expect(requests[0]!.contexts).toEqual([{source_resource_id:parser.sourceResourceId,parse_run_id:parser.parseRunId}]);
   const row=(await root.query('SELECT * FROM rag_ingestion_versions WHERE id=$1',[created.documentVersionId])).rows[0];
   const chunks:Buffer[]=[];for await(const chunk of await s.storage.read(row.canonical_content_uri))chunks.push(Buffer.from(chunk));expect(Buffer.concat(chunks).toString()).toBe(lastResponse!.results[0]!.content);
   const assets=(await root.query('SELECT * FROM rag_document_assets WHERE version_id=$1',[created.documentVersionId])).rows;
   expect(assets).toHaveLength(1);expect(assets[0]).toMatchObject({upload_status:'ready',char_start:null,char_end:null});
   const assetConfig={...s.apiConfig,storageDriver:'aliyun-oss' as const,storageAliyunOss:{region:'cn-beijing',endpoint:'https://oss.example.invalid',bucket:'fixture-bucket',accessKeyId:'test',accessKeySecret:'test',secure:true,timeoutMs:1000,keyPrefix:'fixture-resources',maxBytes:100000}};
   const assetRepository=new RagIngestionRepository(s.apiPool,assetConfig);
   const read=vi.fn(async()=>{throw new Error('DOWNLOAD_PROXY_FORBIDDEN');}),signUrl=vi.fn(async(key:string)=>`https://signed.test/${key}`),directStorage={read,signUrl};
   const imageLink=await assetRepository.asset(s.scope,created.jobId,assets[0].id,directStorage);
   expect(imageLink).toMatchObject({url:`https://signed.test/${assets[0].id}`,mimeType:assets[0].mime_type,sizeBytes:Number(assets[0].byte_size)});
   expect(signUrl).toHaveBeenCalledExactlyOnceWith(assets[0].id,900);
   const extractionLink=await assetRepository.extraction(s.scope,created.jobId,directStorage);
   expect(extractionLink).toMatchObject({url:`https://signed.test/${row.parse_artifact_uri}`,mimeType:'application/json',contentEncoding:'gzip'});
   expect(signUrl).toHaveBeenLastCalledWith(row.parse_artifact_uri,900,{contentEncoding:'gzip'});expect(read).not.toHaveBeenCalled();
   await expect(assetRepository.asset(s.scope,created.jobId,randomUUID(),directStorage)).rejects.toMatchObject({code:'RESOURCE_NOT_FOUND'});
   await expect(new RagIngestionRepository(s.apiPool,{...assetConfig,storageAliyunOss:{...assetConfig.storageAliyunOss,bucket:'other-bucket'}}).asset(s.scope,created.jobId,assets[0].id,directStorage)).rejects.toMatchObject({code:'DOCUMENT_ASSET_STORAGE_UNAVAILABLE'});
   await expect(new RagIngestionRepository(s.apiPool,{...assetConfig,storageAliyunOss:{...assetConfig.storageAliyunOss,keyPrefix:'other-prefix'}}).asset(s.scope,created.jobId,assets[0].id,directStorage)).rejects.toMatchObject({code:'DOCUMENT_ASSET_STORAGE_UNAVAILABLE'});
   expect(signUrl).toHaveBeenCalledTimes(2);expect(read).not.toHaveBeenCalled();
   expect(Number((await root.query('SELECT count(*) FROM kb_document_keyword_builds WHERE source_id=$1 AND published',[created.documentVersionId])).rows[0].count)).toBe(1);
   const assetApi=await buildApiServer({config:assetConfig}),readObject=vi.spyOn(AliyunOssStorageAdapter.prototype,'read').mockRejectedValue(new Error('DOWNLOAD_PROXY_FORBIDDEN'));
   try{
    const extractionPath=`/api/v1/rag/ingestions/${created.jobId}/extraction`,assetPath=`/api/v1/rag/ingestions/${created.jobId}/assets/${assets[0].id}`;
    const response=await assetApi.inject({method:'GET',url:extractionPath,headers:fixtureScopeHeaders(s.bearer)});
    expect(response.statusCode,response.body).toBe(200);expect(response.headers['cache-control']).toBe('no-store');
    const data=response.json().data,signed=new URL(data.url);expect(data).toMatchObject({mimeType:'application/json',contentEncoding:'gzip'});
    expect(signed.pathname).toBe(`/fixture-resources/${row.parse_artifact_uri}`);expect(signed.searchParams.has('response-content-type')).toBe(false);expect(signed.searchParams.get('response-content-encoding')).toBe('gzip');
    expect(response.body).not.toContain('data_base64');expect(data).not.toHaveProperty('results');expect(Date.parse(data.expiresAt)).toBeGreaterThan(Date.now());
    const imageResponse=await assetApi.inject({method:'GET',url:assetPath,headers:fixtureScopeHeaders(s.bearer)});
    expect(imageResponse.statusCode,imageResponse.body).toBe(200);expect(imageResponse.headers['cache-control']).toBe('no-store');
    expect(imageResponse.json().data).toMatchObject({mimeType:assets[0].mime_type,sizeBytes:Number(assets[0].byte_size)});
    expect(new URL(imageResponse.json().data.url).pathname).toBe(`/fixture-resources/${assets[0].id}`);
    expect(new URL(imageResponse.json().data.url).searchParams.has('response-content-type')).toBe(false);
    const other=await insertFixtureUser(root),otherToken=await insertFixtureSession(root,other,randomUUID());
    for(const url of [extractionPath,assetPath])expect((await assetApi.inject({method:'GET',url,headers:fixtureScopeHeaders(otherToken)})).statusCode).toBe(404);
    expect((await assetApi.inject({method:'GET',url:`/api/v1/rag/ingestions/${randomUUID()}/extraction`,headers:fixtureScopeHeaders(s.bearer)})).statusCode).toBe(404);
    expect((await assetApi.inject({method:'GET',url:`/api/v1/rag/ingestions/${created.jobId}/assets/${randomUUID()}`,headers:fixtureScopeHeaders(s.bearer)})).statusCode).toBe(404);
    await s.repository.action(s.scope,created.jobId,'delete');
    for(const url of [extractionPath,assetPath])expect((await assetApi.inject({method:'GET',url,headers:fixtureScopeHeaders(s.bearer)})).statusCode).toBe(404);
    expect(readObject).not.toHaveBeenCalled();
   }finally{readObject.mockRestore();await assetApi.close();}
   expect(errors).toHaveLength(0);
  }finally{await s.close();}
 });
 it('releases the Worker lease immediately while keeping the remote slot, then resumes from a callback without GET',async()=>{
  const s=await setup('async','pending');try{
   const created=await s.start(),first=await s.attempt(created.jobId);
   expect(await s.engine.executeAndFollowHandoff(first)).toBe(false);const waiting=await s.task(created.jobId);
   expect(waiting).toMatchObject({state:'waiting_external',lease_owner:null,external_state:'submitted',attempt_no:1,resume_count:0});
   expect(getCount).toBe(0);expect(postCount).toBe(1);expect(await s.engine.heartbeat(first)).toBe(false);
   expect(await redis.zcard(s.nodePrefix+':active')).toBe(1);
   const [id,remote]=[...remoteJobs][0]!;await deliverCallback!(remote.callbackUrl,id,remote.response);
   const due=(await root.query("SELECT available_at<=clock_timestamp() AS due FROM task_outbox WHERE task_id=$1 AND status='pending'",[created.jobId])).rows[0];expect(due.due).toBe(true);
   expect(await s.run(await s.attempt(created.jobId))).toBeUndefined();
   const done=await s.task(created.jobId);expect(done).toMatchObject({state:'succeeded',attempt_no:3,resume_count:2});expect(getCount).toBe(0);expect(sourceReads).toBe(0);
   expect(await redis.zcard(s.nodePrefix+':active')).toBe(0);expect(errors).toHaveLength(0);
  }finally{await s.close();}
 });
 it('performs bounded fallback GET after a lost callback, keeps original node settings and never redownloads or resubmits',async()=>{
  const s=await setup('async','get-error');try{
   const created=await s.start();expect(await s.run(await s.attempt(created.jobId))).toBeUndefined();expect((await s.task(created.jobId)).state).toBe('waiting_external');expect(getCount).toBe(0);
   await root.query("UPDATE tasks SET available_at=clock_timestamp()-interval '1 second' WHERE id=$1",[created.jobId]);
   expect(await s.run(await s.attempt(created.jobId))).toBeTruthy();expect((await s.task(created.jobId)).state).toBe('reconciling');
   await root.query(`UPDATE processing_nodes SET config=jsonb_set(config,'{documentApi,timeoutSeconds}','4000'),revision=revision+1 WHERE id=$1`,[s.nodeId]);
   await root.query("UPDATE tasks SET available_at=clock_timestamp()-interval '1 second' WHERE id=$1",[created.jobId]);
   expect(await s.run(await s.attempt(created.jobId))).toBeUndefined();expect(postCount).toBe(1);expect(sourceReads).toBe(0);expect((await s.task(created.jobId)).state).toBe('succeeded');
  }finally{await s.close();}
 });
 it('retains ambiguous submission without a job ID and never blindly reclaims/resubmits it',async()=>{
  const s=await setup('async','unknown-post');try{
   const created=await s.start();expect(await s.run(await s.attempt(created.jobId))).toBeTruthy();const task=await s.task(created.jobId);
   expect(task).toMatchObject({state:'reconciling',external_state:'unknown'});expect(task.external_reference).toMatch(/^xberg-intent:/);
   await root.query("UPDATE tasks SET available_at=clock_timestamp()-interval '1 second' WHERE id=$1",[created.jobId]);expect(await s.engine.claim(created.jobId,randomUUID())).toBeNull();expect(postCount).toBe(1);
   expect(await redis.zcard(s.nodePrefix+':active')).toBe(1);
  }finally{await s.close();}
 });
 it.each(['accepted','missing','cancelled'] as const)('reconciles an identified ACK submission after a lost reply (%s)',async outcome=>{
  const origin='http://docling-cpu.ns-applications.svc.cluster.local:8000';
  const elastic='http://docling-cpu-elastic.ns-applications.svc.cluster.local:8000';
  const fetchLocal=globalThis.fetch;
  const routing=vi.spyOn(globalThis,'fetch').mockImplementation(async(input,init)=>{
   const url=new URL(input instanceof Request?input.url:String(input));
   if(url.origin===elastic)return new Response(null,{status:503});
   if(url.origin!==origin)return fetchLocal(input,init);
   if(url.pathname==='/ready')return new Response(null,{status:200});
   return fetchLocal(new URL(url.pathname+url.search,baseUrl),init);
  });
  const s=await setup('async',outcome==='accepted'?'accepted-without-reply':'unknown-post',false,true,{
   PROCESSING_NODE_DOCUMENT_ACK_ENABLED:'true',PROCESSING_NODES_CLOUD_CONTROL_ENABLED:'true',
   PROCESSING_NODE_DOCUMENT_ACK_REGION_ID:'cn-beijing',
   PROCESSING_NODE_DOCUMENT_ACK_CLUSTER_ID:'c'+randomUUID().replaceAll('-',''),
   PROCESSING_NODE_DOCUMENT_ACK_POOL_ID:'np'+randomUUID().replaceAll('-',''),
   PROCESSING_NODE_DOCUMENT_ACK_ENDPOINTS:origin+','+elastic,
   PROCESSING_NODE_DOCUMENT_ACK_IDLE_SECONDS:'1',
  });
  const readObject=localArtifactReader(s);
  const schedulerPool=poolFor(loadConfig('scheduler',{APP_ENV:'test',DATABASE_URL:process.env.TEST_DATABASE_SCHEDULER_URL,
   REDIS_CACHE_URL:s.workerConfig.redisCacheUrl,REDIS_QUEUE_URL:s.workerConfig.redisQueueUrl}));
  try{
   let clock=Date.now();
   const cloud={describe:async()=>({state:'active' as const,desiredSize:1 as const,totalNodes:1}),
    setDesiredSize:vi.fn(async()=>undefined)};
   const coordinator=createWorkerAckPools(s.workerPool,s.workerConfig,undefined,{documentAckNodePool:cloud,ackNow:()=>clock}).document!;
   const store=new DocumentAckNodePoolStore(s.workerPool,s.workerConfig.processingNodes.documentAck!);
   const {jobId}=await ownedAckCsv(s)();
   await s.runDue(jobId);
   await coordinator.collect();
   await s.runDue(jobId);
   const task=await s.task(jobId),intent=decodeDocumentReference(task.external_reference)!;
   expect(task).toMatchObject({state:'waiting_external',external_state:'unknown'});
   expect(intent).toMatchObject({phase:'intent',jobId:expect.any(String),submitBy:expect.any(Number)});
   const receipt=(await root.query('SELECT id,job_id,deadline_at,consumed FROM document_parse_callbacks WHERE request_id=$1',[intent.requestId])).rows[0];
   expect(receipt).toMatchObject({id:intent.jobId,job_id:intent.jobId,consumed:false});
   expect(receipt.deadline_at.getTime()-intent.submitBy!).toBeGreaterThan(2_000_000);
   expect(intent.submitBy!-Date.now()).toBeGreaterThan(100_000);
   expect(await store.counts()).toMatchObject({active:1});
   expect(postCount).toBe(1);
   // Verify Scheduler can redispatch even if the Worker loses its queued wakeup.
   await root.query("UPDATE task_outbox SET status='superseded' WHERE task_id=$1 AND status='pending'",[jobId]);
   const scheduler=createTaskScheduler(schedulerPool,{publish:async()=>undefined});
   await scheduler.recover();
   expect((await root.query("SELECT 1 FROM task_outbox WHERE task_id=$1 AND status='pending'",[jobId])).rowCount).toBe(1);
   await s.runDue(jobId);
   if(outcome==='accepted'){
    expect(decodeDocumentReference((await s.task(jobId)).external_reference)).toMatchObject({phase:'job',jobId:intent.jobId});
    await s.runDue(jobId);
    expect(await s.task(jobId)).toMatchObject({state:'succeeded'});
    expect(postCount).toBe(1);
   }else{
    expect(await s.task(jobId)).toMatchObject({state:'waiting_external',external_state:'unknown'});
    expect(await pendingDelay(jobId)).toBe(10_000);
    expect((await s.task(jobId)).attempt_no-(await s.task(jobId)).resume_count).toBe(task.attempt_no-task.resume_count);
    expect(await store.counts()).toMatchObject({active:1});
    if(outcome==='cancelled')await new TaskService(s.apiPool,s.apiConfig.appTokenSecret!).mutate(s.scope,jobId,'cancel',randomUUID(),{});
    submissionClock=intent.submitBy!+1;
    await s.runDue(jobId);
    expect(await s.task(jobId)).toMatchObject(outcome==='cancelled'?{state:'cancelled',external_state:'none'}:
     {state:'retry_scheduled',external_state:'none',error_code:'DOCUMENT_EXTRACTION_SUBMISSION_TIMEOUT'});
    expect(await store.counts()).toMatchObject({active:0});
    expect(postCount).toBe(1);
    if(outcome==='missing'){
     scenario='success';autoCallback=true;submissionClock=undefined;
     await s.runDue(jobId);
     expect(await s.task(jobId)).toMatchObject({state:'succeeded'});
     expect(postCount).toBe(2);
     expect([...remoteJobs.keys()]).not.toContain(intent.jobId);
    }
   }
   expect((await root.query('SELECT settled FROM processing_node_assignments WHERE request_id=$1',[intent.requestId])).rows).toEqual([{settled:true}]);
   expect(await store.counts()).toEqual({active:0,queued:0});
   await coordinator.collect();clock+=1100;await coordinator.collect();
   expect(cloud.setDesiredSize).toHaveBeenCalledWith(0,undefined);
   expect(errors).toEqual([]);
  }finally{readObject.mockRestore();routing.mockRestore();await s.close();await schedulerPool.end();}
 },20_000);
 it('uses the other parser slot while one submission has no job ID',async()=>{
  const s=await setup('async','accepted-without-reply');
  try{
   await root.query("UPDATE processing_nodes SET config=jsonb_set(config,'{concurrency}','2') WHERE id=$1",[s.nodeId]);
   const {jobId:ambiguous}=await s.start();
   await s.run(await s.attempt(ambiguous));
   expect(await s.task(ambiguous)).toMatchObject({state:'reconciling',external_state:'unknown'});

   scenario='pending';hold=true;
   const {jobId:second}=await s.start(baseUrl+'/source.pdf?fixture=second');
   const {jobId:third}=await s.start(baseUrl+'/source.pdf?fixture=third');
   await s.run(await s.attempt(second));
   await s.run(await s.attempt(third));
   expect(await s.task(second)).toMatchObject({state:'waiting_external',external_state:'submitted'});
   expect(await s.task(third)).toMatchObject({state:'waiting_external',external_state:'none'});
   expect(await redis.zcard(s.nodePrefix+':active')).toBe(2);
   expect(postCount).toBe(2);
  }finally{await s.close();}
 });
 it('repairs delivery for an expired submission with no job ID and releases only its slot',async()=>{
  const s=await setup('async','pending');
  const schedulerPool=poolFor(loadConfig('scheduler',{APP_ENV:'test',DATABASE_URL:process.env.TEST_DATABASE_SCHEDULER_URL,
   REDIS_CACHE_URL:s.workerConfig.redisCacheUrl,REDIS_QUEUE_URL:s.workerConfig.redisQueueUrl}));
  try{
   await root.query("UPDATE processing_nodes SET config=jsonb_set(config,'{concurrency}','2') WHERE id=$1",[s.nodeId]);
   const {jobId:running}=await s.start(baseUrl+'/source.pdf?fixture=running');
   await s.run(await s.attempt(running));
   const runningRequest=decodeDocumentReference((await s.task(running)).external_reference)!;

   scenario='accepted-without-reply';
   const {jobId:expired,documentVersionId}=await s.start();
   await s.run(await s.attempt(expired));
   const intent=decodeDocumentReference((await s.task(expired)).external_reference)!;
   expect(intent.phase).toBe('intent');
   expect(await redis.zcard(s.nodePrefix+':active')).toBe(2);
   const [lateId,lateJob]=[...remoteJobs].find(([id])=>id!==runningRequest.jobId)!;

   await root.query("UPDATE document_parse_callbacks SET deadline_at='1900-01-01' WHERE task_id=$1",[expired]);
   await root.query("UPDATE tasks SET available_at='1900-01-01' WHERE id=$1",[expired]);
   await root.query("UPDATE task_outbox SET status='superseded' WHERE task_id=$1 AND status='pending'",[expired]);
   const scheduler=createTaskScheduler(schedulerPool,{publish:async()=>undefined});
   await vi.waitFor(async()=>{
    await scheduler.recover();
    expect((await root.query("SELECT 1 FROM task_outbox WHERE task_id=$1 AND status='pending' AND available_at<=now()",[expired])).rowCount).toBe(1);
   },{timeout:5000,interval:50});
   await s.run(await s.attempt(expired));

   expect(await s.task(expired)).toMatchObject({state:'failed',error_code:'DOCUMENT_EXTRACTION_TIMEOUT',external_state:'none'});
   expect((await root.query('SELECT settled FROM processing_node_assignments WHERE request_id=$1',[intent.requestId])).rows).toEqual([{settled:true}]);
   expect((await root.query('SELECT settled FROM processing_node_assignments WHERE request_id=$1',[runningRequest.requestId])).rows).toEqual([{settled:false}]);
   expect(await s.task(running)).toMatchObject({state:'waiting_external',external_state:'submitted'});
   expect(await redis.zcard(s.nodePrefix+':active')).toBe(1);
   expect(postCount).toBe(2);

   const url=new URL(lateJob.callbackUrl);
   await s.api.inject({method:'POST',url:url.pathname+url.search,
    payload:{event:'extraction.completed',event_id:randomUUID(),job_id:lateId,state:'completed',result:lateJob.response}});
   expect(await s.task(expired)).toMatchObject({state:'failed',error_code:'DOCUMENT_EXTRACTION_TIMEOUT',external_state:'none'});
   expect((await root.query('SELECT consumed,result FROM document_parse_callbacks WHERE task_id=$1',[expired])).rows).toEqual([{consumed:true,result:null}]);
   expect((await root.query('SELECT canonical_content_uri FROM rag_ingestion_versions WHERE id=$1',[documentVersionId])).rows[0].canonical_content_uri).toBeNull();

   scenario='pending';
   const {jobId:next}=await s.start(baseUrl+'/source.pdf?fixture=next');
   await s.run(await s.attempt(next));
   expect(await s.task(next)).toMatchObject({state:'waiting_external',external_state:'submitted'});
   expect(postCount).toBe(3);
  }finally{await Promise.all([s.close(),schedulerPool.end()]);}
 });
 it('fails a known parser job that keeps returning 404 at the existing deadline',async()=>{
  const s=await setup('async','pending');
  try{
   const {jobId}=await s.start();
   await s.run(await s.attempt(jobId));
   const request=decodeDocumentReference((await s.task(jobId)).external_reference)!;
   expect(remoteJobs.delete(request.jobId!)).toBe(true);
   await s.runDue(jobId);
   expect(getCount).toBeGreaterThan(0);
   expect(await s.task(jobId)).toMatchObject({external_state:'submitted'});

   await root.query("UPDATE document_parse_callbacks SET deadline_at=now()-interval '1 second' WHERE task_id=$1",[jobId]);
   await s.runDue(jobId);
   expect(await s.task(jobId)).toMatchObject({state:'failed',error_code:'DOCUMENT_EXTRACTION_TIMEOUT',external_state:'none'});
   expect((await root.query('SELECT settled FROM processing_node_assignments WHERE request_id=$1',[request.requestId])).rows).toEqual([{settled:true}]);
   expect(await redis.zcard(s.nodePrefix+':active')).toBe(0);
   expect(postCount).toBe(1);
  }finally{await s.close();}
 });
 it('settles a stored callback after Redis loses the parser keys without readmitting unsafe work',async()=>{
  const s=await setup('async','pending');
  try{
   const {jobId:first}=await s.start();
   await s.run(await s.attempt(first));
   const request=decodeDocumentReference((await s.task(first)).external_reference)!;
   const remote=remoteJobs.get(request.jobId!)!;
   await deliverCallback!(remote.callbackUrl,request.jobId!,remote.response);
   await redis.del(...['state','jobs','waiting','active'].map(key=>s.nodePrefix+':'+key));
   const {jobId:next}=await s.start(baseUrl+'/source.pdf?fixture=after-redis-loss');
   await s.run(await s.attempt(next));
   expect(postCount).toBe(1);
   expect(await s.task(next)).toMatchObject({external_state:'none'});

   await s.run(await s.attempt(first));
   expect(await s.task(first)).toMatchObject({state:'succeeded'});
   expect((await root.query('SELECT settled FROM processing_node_assignments WHERE request_id=$1',[request.requestId])).rows).toEqual([{settled:true}]);
   await s.runDue(next);
   expect(await s.task(next)).toMatchObject({external_state:'submitted'});
   expect(postCount).toBe(2);
  }finally{await s.close();}
 });
 it('sends a single cancellation for an expired known job and ends the task',async()=>{
  const s=await setup('async','pending');
  try{
   const {jobId}=await s.start();
   await s.run(await s.attempt(jobId));
   await root.query("UPDATE document_parse_callbacks SET deadline_at=now()-interval '1 second' WHERE task_id=$1",[jobId]);
   await s.runDue(jobId);
   expect(await s.task(jobId)).toMatchObject({state:'failed',error_code:'DOCUMENT_EXTRACTION_TIMEOUT'});
   expect(await s.engine.claim(jobId,randomUUID())).toBeNull();
   expect(deleteCount).toBe(1);
   expect(postCount).toBe(1);
  }finally{await s.close();}
 });
 it('does not bind or store a valid callback after cutoff while timeout delivery is pending',async()=>{
  const s=await setup('async','accepted-without-reply');
  try{
   const {jobId}=await s.start();
   await s.run(await s.attempt(jobId));
   const before=await s.task(jobId);
   expect(before).toMatchObject({state:'reconciling',external_state:'unknown'});
   const [lateId,lateJob]=[...remoteJobs][0]!;
   const url=new URL(lateJob.callbackUrl);

   await root.query("UPDATE document_parse_callbacks SET deadline_at=now()-interval '1 second' WHERE task_id=$1",[jobId]);
   const response=await s.api.inject({method:'POST',url:url.pathname+url.search,
    payload:{event:'extraction.completed',event_id:randomUUID(),job_id:lateId,state:'completed',result:lateJob.response}});

   expect(response.statusCode).toBe(200);
   expect(await s.task(jobId)).toMatchObject({state:'reconciling',external_state:'unknown',external_reference:before.external_reference});
   expect((await root.query('SELECT job_id,result FROM document_parse_callbacks WHERE task_id=$1',[jobId])).rows).toEqual([{job_id:null,result:null}]);
   expect(postCount).toBe(1);
  }finally{await s.close();}
 });
 it('recovers an accepted submission using its authenticated durable callback without another POST',async()=>{
  const s=await setup('async','accepted-without-reply');try{
   const created=await s.start();expect(await s.run(await s.attempt(created.jobId))).toBeTruthy();
   const before=await s.task(created.jobId);expect(before.external_reference).toMatch(/^xberg-intent:/);
   expect(await s.engine.claim(created.jobId,randomUUID())).toBeNull();
   const [jobId,job]=[...remoteJobs.entries()][0]!,url=new URL(job.callbackUrl).pathname;
   const payload={event:'extraction.completed',event_id:randomUUID(),job_id:jobId,state:'completed',result:job.response};
   const callbacks=await Promise.all([s.api.inject({method:'POST',url,payload}),s.api.inject({method:'POST',url,payload})]);
   expect(callbacks.map(r=>r.statusCode)).toEqual([200,200]);expect(callbacks.map(r=>r.json().data.duplicate).sort()).toEqual([false,true]);
   const bound=await s.task(created.jobId);expect(bound).toMatchObject({state:'reconciling',external_state:'submitted',version:before.version});
   expect(decodeDocumentReference(bound.external_reference)).toMatchObject({phase:'job',jobId});
   expect((await s.api.inject({method:'POST',url,payload:{...payload,job_id:randomUUID()}})).statusCode).toBe(409);
   expect((await s.api.inject({method:'POST',url,payload:{event:'extraction.failed',event_id:randomUUID(),job_id:jobId,state:'failed'}})).statusCode).toBe(409);
   expect(await s.run(await s.attempt(created.jobId))).toBeUndefined();expect((await s.task(created.jobId)).state).toBe('succeeded');
   expect(postCount).toBe(1);expect(sourceReads).toBe(0);expect(getCount).toBe(0);expect(await redis.zcard(s.nodePrefix+':active')).toBe(0);
   expect((await root.query('SELECT count(*)::int AS n FROM task_results WHERE task_id=$1',[created.jobId])).rows[0].n).toBe(1);
   expect((await root.query('SELECT settled FROM processing_node_assignments WHERE request_id=$1',[decodeDocumentReference(bound.external_reference)!.requestId])).rows[0].settled).toBe(true);
   expect((await s.api.inject({method:'POST',url,payload})).json().data.duplicate).toBe(true);expect(await s.engine.claim(created.jobId,randomUUID())).toBeNull();
  }finally{await s.close();}
 });
 it('lets Scheduler recover a lost Worker after a callback binds its still-running intent',async()=>{
  const s=await setup('async','accepted-without-reply');
  const schedulerPool=poolFor(loadConfig('scheduler',{APP_ENV:'test',DATABASE_URL:process.env.TEST_DATABASE_SCHEDULER_URL,
   REDIS_CACHE_URL:s.workerConfig.redisCacheUrl,REDIS_QUEUE_URL:s.workerConfig.redisQueueUrl}));
  try{
   const created=await s.start(),attempt=await s.attempt(created.jobId);
   // Leave the attempt running to model exit before Worker error bookkeeping.
   await expect(s.engine.executeAndFollowHandoff(attempt)).rejects.toBeTruthy();
   const [jobId,job]=[...remoteJobs.entries()][0]!;
   await deliverCallback!(job.callbackUrl,jobId,job.response);expect((await s.task(created.jobId)).state).toBe('running');
   await root.query("UPDATE tasks SET lease_until='1900-01-01' WHERE id=$1",[created.jobId]);
   const scheduler=createTaskScheduler(schedulerPool,{publish:async()=>undefined});
   await vi.waitFor(async()=>{
    await scheduler.recover();
    expect(await s.task(created.jobId)).toMatchObject({state:'reconciling',lease_owner:null,external_state:'submitted'});
   },{timeout:5000,interval:50});
   expect(await s.run(await s.attempt(created.jobId))).toBeUndefined();expect((await s.task(created.jobId)).state).toBe('succeeded');
   expect(postCount).toBe(1);expect(getCount).toBe(0);expect(await redis.zcard(s.nodePrefix+':active')).toBe(0);
  }finally{await Promise.all([s.close(),schedulerPool.end()]);}
 });
 it.each([false,true])('keeps an early callback receipt when the POST reply arrives later (conflicting reply=%s)',async conflicting=>{
  const s=await setup('async');autoCallback=false;let release!:()=>void;const gate=new Promise<void>(done=>{release=done;});beforeAsyncReply=()=>gate;
  try{
   const created=await s.start(),attempt=await s.attempt(created.jobId);
   const operation=s.engine.executeAndFollowHandoff(attempt).catch(async error=>{await s.engine.fail(attempt,error.code??'TEST_FAILED',true);});
   await vi.waitFor(()=>expect(remoteJobs.size).toBe(1),{interval:10,timeout:3000});
   const before=await s.task(created.jobId),[jobId,job]=[...remoteJobs.entries()][0]!;
   const callback=await s.api.inject({method:'POST',url:new URL(job.callbackUrl).pathname,payload:{event:'extraction.completed',event_id:randomUUID(),job_id:jobId,state:'completed',result:job.response}});
   expect(callback.statusCode,callback.body).toBe(200);
   expect(await s.task(created.jobId)).toMatchObject({state:'running',version:before.version,lease_owner:before.lease_owner,lease_until:before.lease_until});
   if(conflicting)replyJobId=randomUUID();release();await operation;
   expect(decodeDocumentReference((await s.task(created.jobId)).external_reference)).toMatchObject({phase:'job',jobId});
   await root.query("UPDATE tasks SET available_at=clock_timestamp()-interval '1 second' WHERE id=$1",[created.jobId]);
   expect(await s.run(await s.attempt(created.jobId))).toBeUndefined();expect((await s.task(created.jobId)).state).toBe('succeeded');
   expect(postCount).toBe(1);expect(getCount).toBe(0);expect(await redis.zcard(s.nodePrefix+':active')).toBe(0);
  }finally{release();await s.close();}
 });
 it('preserves cancellation when an ambiguous submission and its completed callback race',async()=>{
  const s=await setup('async','accepted-without-reply');try{
   const created=await s.start();
   const billing=new BillingService(s.apiPool,{...s.apiConfig,billingMode:'development'});
   const reservation=await billing.reserveCredits({userId:s.scope.userId,taskId:created.jobId,reservationKey:`task:${created.jobId}`,requestedCredits:5n});
   await root.query('UPDATE tasks SET reservation_id=$2 WHERE id=$1',[created.jobId,reservation.reservationId]);
   expect(await s.run(await s.attempt(created.jobId))).toBeTruthy();
   expect((await root.query('SELECT status FROM credit_reservations WHERE reservation_id=$1',[reservation.reservationId])).rows[0].status).toBe('reserved');
   const [jobId,job]=[...remoteJobs.entries()][0]!;
   const [callback]=await Promise.all([
    s.api.inject({method:'POST',url:new URL(job.callbackUrl).pathname,payload:{event:'extraction.completed',event_id:randomUUID(),job_id:jobId,state:'completed',result:job.response}}),
    new TaskService(s.apiPool,s.apiConfig.appTokenSecret!).mutate(s.scope,created.jobId,'cancel',randomUUID(),{}),
   ]);
   expect(callback.statusCode,callback.body).toBe(200);expect((await s.task(created.jobId)).cancel_requested_at).not.toBeNull();
   expect(await s.run(await s.attempt(created.jobId))).toBeTruthy();expect((await s.task(created.jobId)).state).toBe('cancelled');
   expect((await root.query('SELECT status FROM credit_reservations WHERE reservation_id=$1',[reservation.reservationId])).rows[0].status).toBe('released');
   expect((await root.query("SELECT count(*)::int AS n FROM credit_ledger_entries WHERE reservation_id=$1 AND entry_type='release'",[reservation.reservationId])).rows[0].n).toBe(1);
   expect(postCount).toBe(1);expect(deleteCount).toBe(0);expect(await redis.zcard(s.nodePrefix+':active')).toBe(0);
   expect((await root.query('SELECT count(*)::int AS n FROM task_results WHERE task_id=$1',[created.jobId])).rows[0].n).toBe(0);
   expect((await root.query('SELECT canonical_content_uri FROM rag_ingestion_versions WHERE id=$1',[created.documentVersionId])).rows[0].canonical_content_uri).toBeNull();
  }finally{await s.close();}
 });
 it('requires callback authentication and matching submission identity before binding an unknown job',async()=>{
  const s=await setup('async','accepted-without-reply');try{
   const created=await s.start();expect(await s.run(await s.attempt(created.jobId))).toBeTruthy();
   const before=await s.task(created.jobId),reference=decodeDocumentReference(before.external_reference)!;
   const [jobId,job]=[...remoteJobs.entries()][0]!,url=new URL(job.callbackUrl).pathname;
   const payload={event:'extraction.completed',event_id:randomUUID(),job_id:jobId,state:'completed',result:job.response};
   expect((await s.api.inject({method:'POST',url:url.replace('/internal/v1/','/api/v1/'),payload})).statusCode).toBe(404);
   expect((await s.api.inject({method:'POST',url:url.replace(/[^/]+$/,'A'.repeat(43)),payload})).statusCode).toBe(404);
   await root.query('UPDATE tasks SET external_reference=$2 WHERE id=$1',[created.jobId,encodeDocumentReference({...reference,fingerprint:'0'.repeat(64)})]);
   expect((await s.api.inject({method:'POST',url,payload})).statusCode).toBe(409);
   expect((await root.query('SELECT job_id FROM document_parse_callbacks WHERE task_id=$1',[created.jobId])).rows[0].job_id).toBeNull();
   await root.query('UPDATE tasks SET external_reference=$2 WHERE id=$1',[created.jobId,encodeDocumentReference({...reference,requestId:randomUUID()})]);
   expect((await s.api.inject({method:'POST',url,payload})).statusCode).toBe(200);
   expect((await s.task(created.jobId)).external_state).toBe('unknown');expect(await s.engine.claim(created.jobId,randomUUID())).toBeNull();
   // Durable duplicates can repair a matching old intent without overwriting the inbox.
   await root.query('UPDATE tasks SET external_reference=$2 WHERE id=$1',[created.jobId,before.external_reference]);
   expect((await s.api.inject({method:'POST',url,payload})).json().data.duplicate).toBe(true);
   expect(decodeDocumentReference((await s.task(created.jobId)).external_reference)).toMatchObject({phase:'job',jobId});expect(postCount).toBe(1);
  }finally{await s.close();}
 });
 it('recovers pre-submit admission on its original node without submitting twice',async()=>{
  const s=await setup('async');
  const crash=vi.spyOn(ProcessingNodes.prototype,'withNode').mockImplementationOnce(async function(this:ProcessingNodes,capability,input){
   const node=await this.bind(input.requestId,capability),runtime=await this.runtime(node);
   return runtime.machine.withDocumentParser(input,async()=>{throw new ParserExecutionError('TEST_CRASH_BEFORE_SUBMIT');});
  });
  try{
   const created=await s.start();expect(await s.run(await s.attempt(created.jobId))).toBeTruthy();expect(postCount).toBe(0);
   const before=await s.task(created.jobId);expect(before.external_reference).toMatch(/^xberg-bound:/);expect(before.external_state).toBe('none');
   await root.query("UPDATE tasks SET available_at=clock_timestamp()-interval '1 second' WHERE id=$1",[created.jobId]);
   expect(await s.run(await s.attempt(created.jobId))).toBeUndefined();expect(postCount).toBe(1);
   const assignments=(await root.query('SELECT request_id,settled FROM processing_node_assignments WHERE request_id LIKE $1',[created.jobId+':%'])).rows;
   expect(assignments).toEqual([{request_id:created.jobId+':parse:1',settled:true}]);
  }finally{crash.mockRestore();await s.close();}
 });
 it.each([false,true])('releases unsubmitted admission when its signed URL expires (cancelled=%s)',async cancelled=>{
  const s=await setup('async'),expiry=Math.floor(Date.now()/1000)+3600;
  const defer=vi.spyOn(ProcessingNodes.prototype,'withNode').mockImplementationOnce(async function(this:ProcessingNodes,capability,input){
   const node=await this.bind(input.requestId,capability),runtime=await this.runtime(node);
   return runtime.machine.withDocumentParser(input,async()=>{throw new ParserExecutionDeferred('admitting',1);});
  });
  try{
   const created=await s.repository.create(s.scope,{ossUrl:baseUrl+`/source.pdf?Expires=${expiry}`,fileName:'source.pdf',mimeType:'application/pdf'});
   expect(await s.run(await s.attempt(created.jobId))).toBeUndefined();
   expect((await s.task(created.jobId)).external_reference).toMatch(/^xberg-bound:/);expect(postCount).toBe(0);
   if(cancelled)await new TaskService(s.apiPool,s.apiConfig.appTokenSecret!).mutate(s.scope,created.jobId,'cancel',randomUUID(),{});
   await root.query("UPDATE tasks SET available_at=clock_timestamp()-interval '1 second' WHERE id=$1",[created.jobId]);
   const next=await s.attempt(created.jobId),clock=vi.spyOn(Date,'now').mockReturnValue(expiry*1000+1);
   try{expect(await s.run(next)).toBeTruthy();}finally{clock.mockRestore();}
   const task=await s.task(created.jobId);
   expect(task).toMatchObject({state:cancelled?'cancelled':'failed',external_state:'none',error_code:cancelled?'TASK_CANCELLED':'RAG_SOURCE_URL_EXPIRED'});
   expect(decodeDocumentReference(task.external_reference)?.phase).toBe(cancelled?'cancelled':'failed');
   expect((await root.query('SELECT settled FROM processing_node_assignments WHERE request_id LIKE $1',[created.jobId+':%'])).rows).toEqual([{settled:true}]);
   expect(await redis.hlen(s.nodePrefix+':jobs')).toBe(0);expect(await redis.zcard(s.nodePrefix+':active')).toBe(0);expect(postCount).toBe(0);expect(sourceReads).toBe(0);
  }finally{defer.mockRestore();await s.close();}
 });
 it('rechecks signed URL expiry immediately before submission and settles without an HTTP POST',async()=>{
  const s=await setup('async'),expiry=Math.floor(Date.now()/1000)+3600,extract=DocumentExtractionClient.prototype.extract;
  const advance=vi.spyOn(DocumentExtractionClient.prototype,'extract').mockImplementationOnce(async function(this:DocumentExtractionClient,...args:Parameters<DocumentExtractionClient['extract']>){
   const clock=vi.spyOn(Date,'now').mockReturnValue(expiry*1000+1);
   try{return await extract.call(this,...args);}finally{clock.mockRestore();}
  });
  try{
   const created=await s.repository.create(s.scope,{ossUrl:baseUrl+`/source.pdf?Expires=${expiry}`,fileName:'source.pdf',mimeType:'application/pdf'});
   expect(await s.run(await s.attempt(created.jobId))).toBeTruthy();
   expect(await s.task(created.jobId)).toMatchObject({state:'failed',external_state:'none',error_code:'RAG_SOURCE_URL_EXPIRED'});
   expect((await root.query('SELECT settled FROM processing_node_assignments WHERE request_id LIKE $1',[created.jobId+':%'])).rows).toEqual([{settled:true}]);
   expect((await root.query('SELECT job_id,consumed FROM document_parse_callbacks WHERE task_id=$1',[created.jobId])).rows).toEqual([{job_id:null,consumed:true}]);
   expect(postCount).toBe(0);expect(sourceReads).toBe(0);expect(await redis.hlen(s.nodePrefix+':jobs')).toBe(0);
  }finally{advance.mockRestore();await s.close();}
 });
 it('reuses both UUIDs and the complete admission snapshot on a safe same-batch retry',async()=>{
  const s=await setup('sync','failed-file');try{
   const created=await s.start();expect(await s.run(await s.attempt(created.jobId))).toBeTruthy();expect((await s.task(created.jobId)).state).toBe('retry_scheduled');
   await root.query(`UPDATE processing_nodes SET config=jsonb_set(config,'{documentApi,parameters,force_ocr}','true'),revision=revision+1 WHERE id=$1`,[s.nodeId]);
   await root.query("UPDATE tasks SET available_at=clock_timestamp()-interval '1 second' WHERE id=$1",[created.jobId]);
   expect(await s.run(await s.attempt(created.jobId))).toBeUndefined();expect(postCount).toBe(2);expect(requests[0]).toEqual(requests[1]);expect((requests[1]!.config as {force_ocr:boolean}).force_ocr).toBe(false);
  }finally{await s.close();}
 });
 it('settles a deterministic parser input rejection without spending another attempt',async()=>{
  const s=await setup('async','rejected-file');
  try{
   const created=await s.start();
   expect(await s.run(await s.attempt(created.jobId))).toMatchObject({code:'DOCUMENT_EXTRACTION_INPUT_INVALID',retryable:false});
   const task=await s.task(created.jobId);
   expect(task).toMatchObject({state:'failed',external_state:'none',error_code:'DOCUMENT_EXTRACTION_INPUT_INVALID'});
   expect(decodeDocumentReference(task.external_reference)).toMatchObject({phase:'failed',terminalError:'DOCUMENT_EXTRACTION_INPUT_INVALID'});
   expect((await root.query('SELECT consumed,terminal_state,result FROM document_parse_callbacks WHERE task_id=$1',[created.jobId])).rows)
    .toEqual([{consumed:true,terminal_state:'completed',result:null}]);
   expect((await root.query('SELECT settled FROM processing_node_assignments WHERE request_id LIKE $1',[created.jobId+':%'])).rows).toEqual([{settled:true}]);
   expect(postCount).toBe(1);
  }finally{await s.close();}
 });
 it.each([false,true])('settles an Office file error with retry based on provable package structure (root=%s)',async rootRelationships=>{
  const s=await setup('async','failed-office-file');
  const config=mockOssUploadConfig(s.apiConfig),workerConfig=mockOssUploadConfig(s.workerConfig);
  const storage=new StorageService(s.apiPool,config,s.storage,s.uploads);
  const chat=new ChatAttachments(s.apiPool,new ResourceClaims(config,s.uploads),storage,config,new BillingService(s.apiPool,config));
  const files=new ChatAttachmentJobs(s.workerPool,workerConfig,s.storage);
  const engine=createTestTaskEngine(s.workerPool,120_000,{chatAttachments:files});
  try{
   const bytes=sampleOfficePackage(rootRelationships),fileName='source.docx',mimeType='application/vnd.openxmlformats-officedocument.wordprocessingml.document';
   expectedDocumentFileName=fileName;expectedDocumentBytes=bytes;
   const upload=await storage.createUpload(s.scope,{fileName,mimeType,sizeBytes:BigInt(bytes.length)},randomUUID());
   await s.storage.uploadPart(upload.uploadUrl,bytes);
   await storage.complete(s.scope,upload.uploadId,randomUUID());
   const draft={threadId:randomUUID(),messageId:randomUUID(),resourceId:upload.resourceId};
   const prepared=await chat.prepare(s.scope,draft),id=prepared.taskId!;
   const code=rootRelationships?'DOCUMENT_EXTRACTION_PROVIDER_FAILED':'DOCUMENT_EXTRACTION_INPUT_INVALID';
   expect(await s.run(await s.attempt(id),engine)).toMatchObject({code,retryable:rootRelationships});
   const task=await s.task(id);
   expect(task).toMatchObject({state:rootRelationships?'retry_scheduled':'failed',external_state:'none',error_code:code});
   expect(decodeDocumentReference(task.external_reference)?.terminalError).toBe(rootRelationships?undefined:code);
   expect((await root.query('SELECT consumed,terminal_state,result FROM document_parse_callbacks WHERE task_id=$1',[id])).rows)
    .toEqual([{consumed:true,terminal_state:'completed',result:null}]);
   expect((await root.query('SELECT settled FROM processing_node_assignments WHERE request_id LIKE $1',[id+':%'])).rows).toEqual([{settled:true}]);
   expect(postCount).toBe(1);
   if(rootRelationships){
    extractedFixtureText='Recovered document';
    await root.query('UPDATE tasks SET available_at=now() WHERE id=$1',[id]);
    expect(await s.run(await s.attempt(id),engine)).toBeUndefined();
    expect(await s.task(id)).toMatchObject({state:'succeeded',external_state:'none'});
    expect(postCount).toBe(2);
   }else expect((await chat.prepare(s.scope,{...draft,statusOnly:true})).state).toBe('failed');
   expect(errors).toEqual([]);
  }finally{await files.close();await s.close();}
 });
 it('settles a Docling-shaped failed file callback and retries the same source',async()=>{
  const s=await setup('async','failed-docling-file');
  try{
   const created=await s.start();
   expect(await s.run(await s.attempt(created.jobId))).toMatchObject({code:'DOCUMENT_EXTRACTION_FAILED'});
   expect(await s.task(created.jobId)).toMatchObject({state:'retry_scheduled',external_state:'none'});
   expect((await root.query('SELECT consumed,terminal_state FROM document_parse_callbacks WHERE task_id=$1',[created.jobId])).rows)
    .toEqual([{consumed:true,terminal_state:'completed'}]);
   expect((await root.query('SELECT settled FROM processing_node_assignments WHERE request_id LIKE $1',[created.jobId+':%'])).rows)
    .toEqual([{settled:true}]);
   expect(errors).toEqual([]);
   await root.query("UPDATE tasks SET available_at=clock_timestamp()-interval '1 second' WHERE id=$1",[created.jobId]);
   expect(await s.run(await s.attempt(created.jobId))).toBeUndefined();
   expect(await s.task(created.jobId)).toMatchObject({state:'succeeded'});
   expect(requests[0]!.contexts).toEqual(requests[1]!.contexts);
  }finally{await s.close();}
 });
 it.each([false,true])('settles cancellation after a terminal status; ambiguous DELETE is not resent (uncertain=%s)',async uncertain=>{
  const s=await setup('async',uncertain?'cancel-error':'pending');try{
   const created=await s.start();expect(await s.run(await s.attempt(created.jobId))).toBeUndefined();
   await new TaskService(s.apiPool,s.apiConfig.appTokenSecret!).mutate(s.scope,created.jobId,'cancel',randomUUID(),{});
   expect(await s.run(await s.attempt(created.jobId))).toBeTruthy();
   if(uncertain){expect((await s.task(created.jobId)).state).toBe('reconciling');await root.query("UPDATE tasks SET available_at=clock_timestamp()-interval '1 second' WHERE id=$1",[created.jobId]);expect(await s.run(await s.attempt(created.jobId))).toBeTruthy();}
   expect((await s.task(created.jobId)).state).toBe('cancelled');expect(postCount).toBe(1);expect(deleteCount).toBe(1);expect(await redis.zcard(s.nodePrefix+':active')).toBe(0);
   expect(Number((await root.query('SELECT count(*) FROM task_results WHERE task_id=$1',[created.jobId])).rows[0].count)).toBe(0);
  }finally{await s.close();}
 });
 it.each([['pdf','application/pdf'],['txt','text/plain'],['md','text/markdown'],['csv','text/csv']])('sends FILE_UPLOAD %s as a URL to the external extractor without source reads',async(ext,mime)=>{
  const s=await setup('async');const text=new TextIngestionJobs(s.workerPool,s.workerConfig,s.deps);
  try{
   s.apiConfig.rag.providerMode='disabled';s.workerConfig.rag.providerMode='disabled';
   const service=new TextIngestionService(s.apiPool,s.apiConfig),job=await service.create(s.scope,{source_type:'FILE_UPLOAD',origin_resource_uri:baseUrl+'/source.'+ext},randomUUID());
   const row=(await root.query('SELECT current_task_id FROM text_ingestion_jobs WHERE id=$1',[job.id])).rows[0];
   const engine=createTestTaskEngine(s.workerPool, 120000, { textIngestion: text });
   const attempt=await s.attempt(row.current_task_id);
   expect(await s.run(attempt,engine)).toBeUndefined();const saved=(await root.query('SELECT * FROM text_ingestion_jobs WHERE id=$1',[job.id])).rows[0];
   expect(sourceReads).toBe(0);expect(postCount).toBe(1);expect(requests[0]!.inputs).toEqual([{kind:'uri',uri:baseUrl+'/source.'+ext,mime_type:mime}]);
   expect(saved.ingest_status).toBe('success');expect(saved.raw_content).toBe(lastResponse!.results[0]!.content);expect(requests[0]!.contexts).toEqual([{source_resource_id:job.id,parse_run_id:row.current_task_id}]);
  }finally{await text.close();await s.close();}
 });
 it.each([['rag',true],['text',true],['rag',false],['text',false]] as const)(
  'routes a whitelist URL from %s, registered URI parser=%s',async(entry,registered)=>{
  const origin='http://docling-cpu.ns-applications.svc.cluster.local:8000';
  const elastic='http://docling-cpu-elastic.ns-applications.svc.cluster.local:8000';
  const fetchLocal=globalThis.fetch;
  const routing=vi.spyOn(globalThis,'fetch').mockImplementation(async(input,init)=>{
   const url=new URL(input instanceof Request?input.url:String(input));
   if(url.origin===elastic)return new Response(null,{status:503});
   if(url.origin!==origin)return fetchLocal(input,init);
   if(url.pathname==='/ready')return new Response(null,{status:200});
   return fetchLocal(new URL(url.pathname+url.search,baseUrl),init);
  });
  const s=await setup('async','success',false,true,{
   PROCESSING_NODE_DOCUMENT_ACK_ENABLED:'true',PROCESSING_NODES_CLOUD_CONTROL_ENABLED:'true',
   PROCESSING_NODE_DOCUMENT_ACK_REGION_ID:'cn-beijing',
   PROCESSING_NODE_DOCUMENT_ACK_CLUSTER_ID:'c'+randomUUID().replaceAll('-',''),
   PROCESSING_NODE_DOCUMENT_ACK_POOL_ID:'np'+randomUUID().replaceAll('-',''),
   PROCESSING_NODE_DOCUMENT_ACK_ENDPOINTS:origin+','+elastic,
  });
  const cleanup=vi.fn(async()=>undefined);
  const stage=vi.spyOn(externalDocuments,'stageExternalDocument').mockResolvedValue({
   open:async()=>Readable.from([pdf]),cleanup,
  });
  const text=new TextIngestionJobs(s.workerPool,s.workerConfig,s.deps,s.storage);
  try{
   if(!registered)await root.query('DELETE FROM processing_nodes WHERE id=$1',[s.nodeId]);
   const url=baseUrl+'/source.pdf';
   let id:string;
   if(entry==='rag')id=(await s.start(url)).jobId;
   else {
    const job=await new TextIngestionService(s.apiPool,s.apiConfig).create(s.scope,{source_type:'FILE_UPLOAD',origin_resource_uri:url},randomUUID());
    id=(await root.query('SELECT current_task_id FROM text_ingestion_jobs WHERE id=$1',[job.id])).rows[0].current_task_id;
   }
   const ack=s.workerConfig.processingNodes.documentAck!;
   const store=new DocumentAckNodePoolStore(s.workerPool,ack);
   expect(await s.task(id)).toMatchObject({state:'queued',pending_document_node_id:null});
   expect(await store.counts()).toEqual({queued:0,active:0});
   if(!registered) {
    const fakeAck={describe:async()=>({state:'active' as const,desiredSize:1 as const,totalNodes:1}),setDesiredSize:async()=>undefined};
    await createWorkerAckPools(s.workerPool,s.workerConfig,undefined,{documentAckNodePool:fakeAck,cache:redis}).document!.collect();
   }
   const engine=entry==='rag'?s.engine:createTestTaskEngine(s.workerPool,120000,{textIngestion:text});
   expect(await s.run(await s.attempt(id),engine)).toBeUndefined();
   expect(await s.task(id)).toMatchObject({state:'succeeded',pending_document_node_id:null});
   expect(postCount).toBe(1);
   const assignments=(await root.query('SELECT node_id,settled FROM processing_node_assignments WHERE request_id LIKE $1',[id+':parse:%'])).rows;
   expect(assignments).toEqual([{node_id:registered?s.nodeId:ack.endpoints[0].nodeId,settled:true}]);
   if(registered){
    expect(requests[0]).toMatchObject({inputs:[{kind:'uri',uri:url,mime_type:'application/pdf'}]});
    expect(stage).not.toHaveBeenCalled();
   }else {
    expect(requests[0]).toMatchObject({inputs:[],config:{ocr_enabled:true,export_images:true,native_fast_path:true}});
    expect(stage).toHaveBeenCalledExactlyOnceWith(url,s.workerConfig,expect.any(AbortSignal));
    expect(cleanup).toHaveBeenCalledTimes(1);
   }
  }finally{stage.mockRestore();routing.mockRestore();await text.close();await s.close();}
 });
 it.each(['invalid', 'native', 'long'])('routes owned OSS PDF text imports, content=%s',async(kind)=>{
  const lightweight=kind==='native';
  const origin='http://docling-cpu.ns-applications.svc.cluster.local:8000';
  const fetchLocal=globalThis.fetch;
  const routing=vi.spyOn(globalThis,'fetch').mockImplementation(async(input,init)=>{
   const url=new URL(input instanceof Request?input.url:String(input));
   if(url.origin==='http://docling-cpu-elastic.ns-applications.svc.cluster.local:8000')return new Response(null,{status:503});
   if(url.origin!==origin)return fetchLocal(input,init);
   if(url.pathname==='/ready')return new Response(null,{status:200});
   return fetchLocal(new URL(url.pathname+url.search,baseUrl),init);
  });
  const s=await setup('async','success',false,true,{
   PROCESSING_NODE_DOCUMENT_ACK_ENABLED:'true',PROCESSING_NODES_CLOUD_CONTROL_ENABLED:'true',
   PROCESSING_NODE_DOCUMENT_ACK_REGION_ID:'cn-beijing',
   PROCESSING_NODE_DOCUMENT_ACK_CLUSTER_ID:'c'+randomUUID().replaceAll('-',''),
   PROCESSING_NODE_DOCUMENT_ACK_POOL_ID:'np'+randomUUID().replaceAll('-',''),
   PROCESSING_NODE_DOCUMENT_ACK_ENDPOINTS:origin+',http://docling-cpu-elastic.ns-applications.svc.cluster.local:8000',
  });
  Object.assign(s.apiConfig,mockOssUploadConfig(s.apiConfig));
  Object.assign(s.workerConfig,mockOssUploadConfig(s.workerConfig));
  const text=new TextIngestionJobs(s.workerPool,s.workerConfig,s.deps,s.storage);
  const readObject=localArtifactReader(s);
  try{
   s.apiConfig.rag.providerMode='disabled';s.workerConfig.rag.providerMode='disabled';
   const storage=new StorageService(s.apiPool,s.apiConfig,s.storage,s.uploads);
   const bytes=kind==='long' ? samplePdf(Array(24).fill('60 650 300 20 re S'))
    : lightweight ? samplePdf(['BT /F1 12 Tf 72 720 Td (Original imported content) Tj ET']) : pdf;
   expectedDocumentBytes=Buffer.from(bytes);
   const upload=await storage.createUpload(s.scope,{fileName:'source.pdf',mimeType:'application/pdf',sizeBytes:BigInt(bytes.length)},randomUUID());
   await s.storage.uploadPart(upload.uploadUrl,bytes);
   s.storage.setHeadMetadata(upload.resourceId,{version:'oss-version:source-version'});
   await storage.complete(s.scope,upload.uploadId,randomUUID());
   const {url}=await storage.playback(s.scope,upload.resourceId);
   s.apiConfig.rag.sourceAllowedHosts=[new URL(url).hostname];
   s.workerConfig.rag.sourceAllowedHosts=s.apiConfig.rag.sourceAllowedHosts;
   const claims=new ResourceClaims(s.apiConfig,s.uploads);
   const job=await new TextIngestionService(s.apiPool,s.apiConfig,claims).create(s.scope,{source_type:'FILE_UPLOAD',origin_resource_uri:url},randomUUID());
   const {current_task_id:taskId}=(await root.query('SELECT current_task_id FROM text_ingestion_jobs WHERE id=$1',[job.id])).rows[0];
   const fakeAck={describe:async()=>({state:'active' as const,desiredSize:1 as const,totalNodes:1,name:'doc-cpu'}),setDesiredSize:async()=>undefined};
   const coordinator=createWorkerAckPools(s.workerPool,s.workerConfig,undefined,{documentAckNodePool:fakeAck,cache:redis}).document!;
   await coordinator.collect();
   const ack=s.workerConfig.processingNodes.documentAck!;
   const store=new DocumentAckNodePoolStore(s.workerPool,ack);
   expect(store.readyEndpoints(await store.read())).toHaveLength(1);
   const read=vi.spyOn(s.storage,'read');
   const engine=createTestTaskEngine(s.workerPool,120000,{textIngestion:text});
   const runText=async()=>s.run(await s.attempt(taskId),engine);
   if(kind==='invalid')await runText();else await withColdPdfWorker(runText);
   if(kind==='long'){
    const {rows}=await root.query("SELECT snapshot->'estimateSeconds' AS seconds FROM processing_node_assignments WHERE request_id LIKE $1",[taskId+':parse:%']);
    expect(rows).toEqual([{seconds:50}]);
   }
   expect(await s.task(taskId)).toMatchObject({state:'succeeded',error_code:null});
   if(lightweight) {
    expect(requests).toEqual([]);
    expect(decodeDocumentReference((await s.task(taskId)).external_reference)).toMatchObject({phase:'complete',local:true});
    const content=(await root.query('SELECT raw_content FROM text_ingestion_jobs WHERE id=$1',[job.id])).rows[0]?.raw_content;
    expect(content).toContain('Original imported content');
   } else {
    expect(requests[0]).toMatchObject({contexts:[{source_resource_id:upload.resourceId,parse_run_id:taskId}],
     config:{ocr_enabled:true,export_images:true,native_fast_path:true}});
   }
   expect(read.mock.calls.map(args=>args.slice(0,3))).toContainEqual([upload.resourceId,undefined,'oss-version:source-version']);
   // RAG also receives the original as a signed link without an explicit ID.
   // It must use the same ownership/version and never select the URI parser.
   const linked=await s.repository.create(s.scope,{ossUrl:url,fileName:'source.pdf',mimeType:'application/pdf'});
   expect(await s.task(linked.jobId)).toMatchObject({pending_document_node_id:null});
   const runRag=async()=>s.run(await s.attempt(linked.jobId));
   expect(await (lightweight?withColdPdfWorker(runRag):runRag())).toBeUndefined();
   const version=(await root.query('SELECT source_object_key,parser_provider,processing_snapshot FROM rag_ingestion_versions WHERE id=$1',[linked.documentVersionId])).rows[0];
   expect(version).toMatchObject({source_object_key:upload.resourceId,parser_provider:lightweight?'local':'xberg',
    processing_snapshot:{parser:{sourceResourceId:upload.resourceId}}});
   expect(postCount).toBe(lightweight?0:2);
  }finally{readObject.mockRestore();routing.mockRestore();await text.close();await s.close();}
 });
 it.each([false,true])('resumes accepted text jobs after URL expiry and allowlist removal (cancelled=%s)',async cancelled=>{
  const s=await setup('async','pending'),text=new TextIngestionJobs(s.workerPool,s.workerConfig,s.deps),expiry=Math.floor(Date.now()/1000)+60;
  const engine=createTestTaskEngine(s.workerPool, 120000, { textIngestion: text });
  try{
   const job=await new TextIngestionService(s.apiPool,s.apiConfig).create(s.scope,{source_type:'FILE_UPLOAD',origin_resource_uri:baseUrl+`/source.md?Expires=${expiry}`},randomUUID());
   const taskId=(await root.query('SELECT current_task_id FROM text_ingestion_jobs WHERE id=$1',[job.id])).rows[0].current_task_id;
   expect(await s.run(await s.attempt(taskId),engine)).toBeUndefined();expect(postCount).toBe(1);
   s.workerConfig.rag.sourceAllowedHosts=[];
   if(cancelled)await new TaskService(s.apiPool,s.apiConfig.appTokenSecret!).mutate(s.scope,taskId,'cancel',randomUUID(),{});
   else {const [id,remote]=[...remoteJobs][0]!;await deliverCallback!(remote.callbackUrl,id,remote.response);}
   const next=await s.attempt(taskId),clock=vi.spyOn(Date,'now').mockReturnValue(expiry*1000+1);
   try{await s.run(next,engine);}finally{clock.mockRestore();}
   expect((await s.task(taskId)).state).toBe(cancelled?'cancelled':'succeeded');
   expect(postCount).toBe(1);expect(sourceReads).toBe(0);expect(deleteCount).toBe(cancelled?1:0);expect(await redis.hlen(s.nodePrefix+':jobs')).toBe(0);
  }finally{await text.close();await s.close();}
 });
 it.each([false,true])('reuses an already uploaded mother resource and serializes same-batch retries across admission keys (versioned=%s)',async versioned=>{
  const s=await setup('sync');
  const readObject=localArtifactReader(s);
  try{
   Object.assign(s.apiConfig,mockOssUploadConfig(s.apiConfig));
   Object.assign(s.workerConfig,mockOssUploadConfig(s.workerConfig));
   Object.assign(s.apiConfig.storageAliyunOss!,{endpoint:'https://oss-cn-beijing-internal.aliyuncs.com',publicEndpoint:testOssConfig.endpoint});
   const storage=new StorageService(s.apiPool,s.apiConfig,s.storage,s.uploads),upload=await storage.createUpload(s.scope,{fileName:'source.pdf',mimeType:'application/pdf',sizeBytes:BigInt(pdf.byteLength)},randomUUID());
   await s.storage.uploadPart(upload.uploadUrl,pdf);
   s.storage.setHeadMetadata(upload.resourceId,{version:versioned?'oss-version:source-version':'etag:"source-etag"'});
   await storage.complete(s.scope,upload.uploadId,randomUUID());
   const sourceUrl=(await storage.playback(s.scope,upload.resourceId)).url;
   expect(new URL(sourceUrl).searchParams.get('versionId')).toBe(versioned?'source-version':null);
   const batch=randomUUID(),input={ossUrl:sourceUrl,fileName:'source.pdf',mimeType:'application/pdf',sourceResourceId:upload.resourceId,parseRunId:batch};
   const wrongVersion=new URL(sourceUrl);wrongVersion.searchParams.set('versionId','different-version');
   await expect(s.repository.create(s.scope,{...input,ossUrl:wrongVersion.toString()})).rejects.toMatchObject({code:'RAG_SOURCE_RESOURCE_MISMATCH'});
   if(versioned){
    const missingVersion=new URL(sourceUrl);missingVersion.searchParams.delete('versionId');
    await expect(s.repository.create(s.scope,{...input,ossUrl:missingVersion.toString()})).rejects.toMatchObject({code:'RAG_SOURCE_RESOURCE_MISMATCH'});
   }
   await expect(s.repository.create(s.scope,{...input,ossUrl:sourceUrl.replace(upload.resourceId,randomUUID())})).rejects.toMatchObject({code:'RAG_SOURCE_RESOURCE_MISMATCH'});
   const results=await Promise.all([s.repository.create(s.scope,{...input,idempotencyKey:randomUUID()}),s.repository.create(s.scope,{...input,idempotencyKey:randomUUID()})]);
   expect(results[0]!.jobId).toBe(results[1]!.jobId);expect(results.filter(r=>r.reused)).toHaveLength(1);
   expect((await root.query('SELECT source_sha256 FROM rag_ingestion_versions WHERE id=$1',[results[0]!.documentVersionId])).rows[0].source_sha256).toBeNull();
   await expect(storage.remove(s.scope,s.workspaceId,upload.resourceId,randomUUID())).rejects.toMatchObject({code:'RESOURCE_REFERENCED'});
   // Simulate an admitted file waiting until its original URL expires. Only its
   // owned resource/version may supply a fresh URL at parser submission time.
   const expired=new URL(sourceUrl);expired.searchParams.set('x-oss-date','20000101T000000Z');
   await root.query('UPDATE rag_ingestion_versions SET source_url=$2 WHERE id=$1',[results[0]!.documentVersionId,expired.href]);
   expect(await s.run(await s.attempt(results[0]!.jobId))).toBeUndefined();expect(sourceReads).toBe(0);expect(postCount).toBe(1);
   expect(requests[0]!.contexts).toEqual([{source_resource_id:upload.resourceId,parse_run_id:batch}]);expect(new URL(String(requests[0]!.inputs[0]!.uri)).pathname).toBe(new URL(sourceUrl).pathname);expect(new URL(String(requests[0]!.inputs[0]!.uri)).searchParams.get('x-oss-expires')).toBe('3600');
   expect(new URL(String(requests[0]!.inputs[0]!.uri)).searchParams.get('x-oss-date')).not.toBe('20000101T000000Z');
   expect(readObject).toHaveBeenCalled();expect(readObject.mock.calls.every(([key])=>key.startsWith('extractions/'))).toBe(true);
   expect(OSS.prototype.request).not.toHaveBeenCalled();
   await expect(s.repository.create(s.scope,{...input,ossUrl:sourceUrl.replace(upload.resourceId,randomUUID())})).rejects.toMatchObject({code:'RAG_SOURCE_RESOURCE_MISMATCH'});
   await s.repository.action(s.scope,results[0]!.jobId,'delete');expect(Number((await root.query("SELECT count(*) FROM resource_refs WHERE resource_id=$1 AND ref_kind='document-source'",[upload.resourceId])).rows[0].count)).toBe(0);
  }finally{readObject.mockRestore();await s.close();}
 });
 it('only hands a cancelled parser step off for its live owner, attempt and recoverable receipt',async()=>{
  const s=await setup('async','pending');try{
   const created=await s.start(),first=await s.attempt(created.jobId);
   const receipt={phase:'job' as const,requestId:`${created.jobId}:parse:${first.attempt}`,fingerprint:'a'.repeat(64),jobId:'accepted-job'};
   await root.query("UPDATE tasks SET external_state='submitted',external_reference=$2 WHERE id=$1",[created.jobId,encodeDocumentReference(receipt)]);
   await new TaskService(s.apiPool,s.apiConfig.appTokenSecret!).mutate(s.scope,created.jobId,'cancel',randomUUID(),{});
   const cancelled=await s.task(created.jobId),outbox=async()=>Number((await root.query('SELECT count(*) AS n FROM task_outbox WHERE task_id=$1',[created.jobId])).rows[0].n),before=await outbox();
   for(const invalid of [{...first,owner:randomUUID()},{...first,attempt:first.attempt+1}]){
    expect(await deferParserAttempt(s.engine,invalid,60000)).toBe(false);expect(await s.task(created.jobId)).toMatchObject({version:cancelled.version,lease_owner:first.owner,lease_until:cancelled.lease_until});expect(await outbox()).toBe(before);
   }
   await root.query("UPDATE tasks SET external_state='unknown',external_reference=$2 WHERE id=$1",[created.jobId,encodeDocumentReference({...receipt,phase:'intent',jobId:undefined})]);
   expect(await deferParserAttempt(s.engine,first,60000)).toBe(false);expect((await s.task(created.jobId)).lease_owner).toBe(first.owner);expect(await outbox()).toBe(before);
   await root.query("UPDATE tasks SET external_state='submitted',external_reference=$2,lease_until=clock_timestamp()-interval '1 second' WHERE id=$1",[created.jobId,encodeDocumentReference(receipt)]);
   expect(await deferParserAttempt(s.engine,first,60000)).toBe(false);expect((await s.task(created.jobId)).lease_owner).toBe(first.owner);expect(await outbox()).toBe(before);
   expect(await s.engine.finish(first,'stale',0)).toBe(false);expect(postCount).toBe(0);
  }finally{await s.close();}
 });
 it('keeps an accepted job ID when cancellation races the POST response',async()=>{
  const s=await setup('async','pending');let release!:()=>void;const gate=new Promise<void>(done=>{release=done;});beforeAsyncReply=()=>gate;
  try{
   const created=await s.start(),first=await s.attempt(created.jobId),operation=s.run(first);
   await vi.waitFor(()=>expect(remoteJobs.size).toBe(1),{interval:10,timeout:3000});
   await new TaskService(s.apiPool,s.apiConfig.appTokenSecret!).mutate(s.scope,created.jobId,'cancel',randomUUID(),{});release();
   expect(await operation).toBeUndefined();expect(await s.task(created.jobId)).toMatchObject({state:'cancel_requested',lease_owner:null,lease_until:null,external_state:'submitted'});
   expect(await s.engine.heartbeat(first)).toBe(false);expect(await s.engine.finish(first,'stale',0)).toBe(false);
   expect(await s.run(await s.attempt(created.jobId))).toBeTruthy();expect((await s.task(created.jobId)).state).toBe('cancelled');expect(deleteCount).toBe(1);expect(postCount).toBe(1);
   expect(await redis.zcard(s.nodePrefix+':active')).toBe(0);
  }finally{release();await s.close();}
 });
 it('cancels an in-flight parse when its existing document is deleted instead of publishing late output',async()=>{
  const s=await setup('async','pending');try{
   const created=await s.start(),operation=s.run(await s.attempt(created.jobId));await vi.waitFor(()=>expect(remoteJobs.size).toBe(1),{interval:10,timeout:3000});
   await s.repository.action(s.scope,created.jobId,'delete');expect(await operation).toBeUndefined();
   expect(await s.task(created.jobId)).toMatchObject({state:'cancel_requested',lease_owner:null,lease_until:null});
   expect(await s.run(await s.attempt(created.jobId))).toBeTruthy();expect((await s.task(created.jobId)).state).toBe('cancelled');expect(deleteCount).toBe(1);expect(postCount).toBe(1);
   const row=(await root.query('SELECT canonical_content_uri,deleted_at FROM rag_ingestion_versions WHERE id=$1',[created.documentVersionId])).rows[0];expect(row.deleted_at).toBeTruthy();expect(row.canonical_content_uri).toBeNull();
   expect(Number((await root.query('SELECT count(*) FROM rag_document_assets WHERE version_id=$1',[created.documentVersionId])).rows[0].count)).toBe(0);
  }finally{await s.close();}
 });
 it.skipIf(!process.env.TEST_MILVUS_ADDRESS)('retrieves parsed content through the existing real BM25 document pipeline without embedding or rerank',async()=>{
  const s=await setup('sync','success',true),queries=new RagQueryService(s.apiPool,s.apiConfig,{index:s.deps.index,embedding:{model:'forbidden',dimensions:1024,embed:async()=>{throw new Error('EMBEDDING_MUST_NOT_RUN');}},rerank:{rerank:async()=>{throw new Error('RERANK_MUST_NOT_RUN');}}});
  try{
   s.apiConfig.rag.providerMode='disabled';s.workerConfig.rag.providerMode='disabled';
   const created=await s.start();expect(await s.run(await s.attempt(created.jobId))).toBeUndefined();
   const result=await queries.query(s.scope,{query:'Native',sourceType:'file',mode:'keyword',documentKey:created.documentVersionId});
   expect(result.mode).toBe('keyword');expect(result.results.length).toBeGreaterThan(0);expect(JSON.stringify(result.results)).toContain('Native');
  }finally{await queries.close();await s.close();}
 });
});
