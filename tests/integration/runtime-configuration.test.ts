import { createProviderClients, ProviderClient } from '../../src/integrations/data-providers/request.js';
import {readFile} from 'node:fs/promises';
import {createCollectionRegistry} from '../../src/integrations/collection/registry.js';
import { createTestTaskEngine } from '../support/task-engine.js';
import {afterAll,beforeAll,describe,it,expect,vi} from 'vitest';
import {randomUUID,createHash} from 'node:crypto';
import {Redis} from 'ioredis';
import {loadTestConfig as loadConfig} from '../sms-fixture.js';
import {poolFor} from '../../src/plugins/dependencies.js';
import {migrate} from '../../src/db/migrate.js';
import {buildAdminServer} from '../../src/apps/admin.js';
import {buildApiServer} from '../../src/apps/api-server.js';
import {hashPassword} from '../../src/modules/identity/crypto.js';
import {ProcessingNodes} from '../../src/modules/processing-nodes/service.js';
import type {ProcessingNode} from '../../src/modules/processing-nodes/model.js';
import {RuntimeSettings,currentRuntimeConfig} from '../../src/modules/runtime-settings/service.js';
import {validateValues,GRAPH_CONCURRENCY_KEY,VOICEPRINT_CONCURRENCY_KEY,SCHEDULER_INTERVAL_KEY} from '../../src/modules/runtime-settings/registry.js';
import {ParserExecutionError,DocumentParserMachine,ParserMachineRedis} from '../../src/lib/document-parser-machine/index.js';
import {ParserMachineIdleMonitor,type MonitorEvents} from '../../src/lib/document-parser-machine/monitor.js';
import {ProcessingNodeJobs} from '../../src/modules/processing-nodes/jobs.js';
import {AliyunEcsPower,type EcsInstance,type EcsPowerPort} from '../../src/integrations/ecs-power.js';
import {insertFixtureUser,insertFixtureSession,testJwtEnv} from './jwt-fixture.js';
import { fixtureScopeHeaders } from './jwt-fixture.js';
import {BillingService} from '../../src/modules/billing/service.js';
import {transaction} from '../../src/modules/identity/store.js';
import {AdminService} from '../../src/modules/admin/service.js';
import {sampleExtraction} from '../support/document-extraction.js';
import {DocumentCallbacks} from '../../src/modules/ingestion/document-callbacks.js';
import {defaultDocumentApi} from '../../src/config/document-extraction.js';
import {RagQueryService} from '../../src/modules/rag/query-service.js';
import {createHealthNotifier} from '../../src/integrations/data-providers/notifications.js';
import {ProviderStatus} from '../../src/integrations/data-providers/status.js';
import {collectionRecorder} from '../../src/modules/data-providers/call-ledger.js';
import {collectionRequest} from '../../src/integrations/collection/http.js';
import {dataXSearch,endpointId,tikHubCollection,justOneSearch} from '../../src/integrations/data-providers/catalog.js';
import {createLinkExtractor} from '../../src/integrations/link-resolution/index.js';
import {createLinkProvider} from '../../src/modules/external-links/provider.js';
import {externalLinkProviderKey,lookupSources} from '../../src/modules/data-providers/access.js';
import {sourceIds,providerKey} from '../../src/integrations/data-providers/catalog.js';
import {ComputeStatusCache} from '../../src/modules/processing-nodes/compute-status.js';

const database=process.env.TEST_DATABASE_MIGRATION_URL,redisUrl=process.env.REDIS_QUEUE_URL;
if(!database||!/^huahuo_test_/.test(new URL(database).pathname.slice(1))||!redisUrl||new URL(redisUrl).hostname!=='127.0.0.1'||Number(new URL(redisUrl).pathname.slice(1))<10)throw Error('ISOLATED_DEPENDENCIES_REQUIRED');
const env={...testJwtEnv,APP_ENV:'test',LOG_LEVEL:'silent',APP_PUBLIC_BASE_URL:'http://runtime-api.test',API_SERVICE_BASE_URL:'http://runtime-api.internal.test',ADMIN_PUBLIC_BASE_URL:'http://runtime-admin.test',APP_TOKEN_SECRET:'a'.repeat(48),ADMIN_SESSION_SECRET:'b'.repeat(48),REDIS_CACHE_URL:process.env.REDIS_CACHE_URL,REDIS_QUEUE_URL:redisUrl,REDIS_KEY_PREFIX:'runtime_'+randomUUID().replaceAll('-',''),RAG_SOURCE_ALLOWED_HOSTS:'files.test'};
const root=poolFor(loadConfig('migrate',{DATABASE_URL:database}));
const adminConfig=loadConfig('admin',{...env,DATABASE_URL:process.env.TEST_DATABASE_ADMIN_URL});
const workerConfig=loadConfig('worker',{...env,DATABASE_URL:process.env.TEST_DATABASE_WORKER_URL});
const adminPool=poolFor(adminConfig),workerPool=poolFor(workerConfig),redis=new Redis(redisUrl,{lazyConnect:true,maxRetriesPerRequest:0});redis.on('error',()=>undefined);
const cache=new Redis(adminConfig.redisCacheUrl,{lazyConnect:true,maxRetriesPerRequest:0});cache.on('error',()=>undefined);
const nodes=new ProcessingNodes(workerPool,workerConfig);
const app=await buildAdminServer({config:adminConfig,dependencies:{pool:adminPool,cache,check:async()=>({postgres:true,schema:true,redisCache:true,redisQueue:true}),close:async()=>undefined}});
let superCookie='',csrf='',operatorCookie='',operatorCsrf='';
const adminIds:string[]=[];
const baseNode=(extra:Partial<ProcessingNode>={}):ProcessingNode=>({id:randomUUID(),name:'Test CPU node',capabilities:['document','audio'],resourceClass:'cpu',mode:'always-on',regionId:null,instanceId:null,privateIp:null,baseUrl:'http://127.0.0.1:18000/'+randomUUID(),healthPath:'',tokenEnv:null,concurrency:1,idleSeconds:60,startupSeconds:10,queueSeconds:10,revision:1,...extra});
const request=()=>({requestId:randomUUID(),fingerprint:createHash('sha256').update('document/config').digest('hex')});
const headers=()=>({cookie:superCookie,origin:env.ADMIN_PUBLIC_BASE_URL,'x-csrf-token':csrf});
async function get(){const r=await app.inject({url:'/admin/api/v1/configuration',headers:{cookie:superCookie}});expect(r.statusCode,r.body).toBe(200);return r.json().data;}
async function save(category:string,values:Record<string,unknown>,revision?:number,custom=headers()){
 return app.inject({method:'PUT',url:'/admin/api/v1/configuration/'+category,headers:custom,payload:{revision:revision??(await get()).revision,values}});
}
async function nodeSave(node:ProcessingNode,revision=0){return app.inject({method:'PUT',url:'/admin/api/v1/processing-nodes/'+node.id,headers:headers(),payload:{node,revision}});}
// Test-only equivalent of publishing a reviewed catalog row; Admin cannot create nodes.
async function publishTestNode(node:ProcessingNode){const {id,revision,...config}=node;await root.query('INSERT INTO processing_nodes(id,config,revision) VALUES($1,$2,$3)',[id,JSON.stringify(config),revision]);}
let originalNodes:Record<string,unknown>[]=[];
beforeAll(async()=>{
 await migrate(loadConfig('migrate',{DATABASE_URL:database}));await Promise.all([redis.connect(),cache.connect()]);originalNodes=(await root.query('SELECT * FROM processing_nodes')).rows;
 await root.query('UPDATE runtime_configuration SET "values"=\'{}\',revision=revision+1');await root.query('DELETE FROM processing_nodes');
 const password='isolated-runtime-password-123';
 for(const role of ['superadmin','operator']){
  const username='runtime_'+role+'_'+randomUUID().slice(0,8);
  const id=randomUUID();adminIds.push(id);await root.query('INSERT INTO admin_users(id,username,password_hash,role) VALUES($1,$2,$3,$4)',[id,username,await hashPassword(password),role]);
  const r=await app.inject({method:'POST',url:'/admin/api/v1/login',headers:{origin:env.ADMIN_PUBLIC_BASE_URL},payload:{username,password}});expect(r.statusCode,r.body).toBe(200);
  const cookie=String(r.headers['set-cookie']).split(';')[0]!;
  if(role==='superadmin'){superCookie=cookie;csrf=r.json().data.csrfToken;}else{operatorCookie=cookie;operatorCsrf=r.json().data.csrfToken;}
 }
});
afterAll(async()=>{
 await app.close();await nodes.close();cache.disconnect();
 await root.query('DELETE FROM admin_sessions WHERE admin_id=ANY($1::uuid[])',[adminIds]);await root.query('DELETE FROM admin_users WHERE id=ANY($1::uuid[])',[adminIds]);
 await root.query('UPDATE runtime_configuration SET "values"=\'{}\',revision=revision+1');await root.query('DELETE FROM processing_nodes');
 for(const row of originalNodes)await root.query('INSERT INTO processing_nodes(id,config,revision,created_at,updated_at) VALUES($1,$2,$3,$4,$5)',[row.id,JSON.stringify(row.config),row.revision,row.created_at,row.updated_at]);
 const keys=await redis.keys(env.REDIS_KEY_PREFIX+':*');if(keys.length)await redis.del(...keys);redis.disconnect();
 await Promise.all([root.end(),adminPool.end(),workerPool.end()]);
});

describe('categorized runtime configuration: real isolated PostgreSQL/Redis, no paid provider',()=>{
 it('shares passive health across workers without restricting concurrent requests',async()=>{
  const prefix=workerConfig.queuePrefix+':health:'+randomUUID();
  const workers=Array.from({length:8},()=>new ProviderStatus(prefix,cache).health);
  const health=workers[0]!;
  const id=endpointId({provider:'justone',path:justOneSearch.douyin,method:'GET'});
  const at=Date.now();
  const report=(sample:string,index:number)=>workers[index]!.reportResult({id,at,sample,outcome:'FAILURE'});
  await Promise.all(workers.map((_,i)=>report('duplicate',i)));
  expect(await health.getStatus(id)).toBe('UNKNOWN');
  await Promise.all([report('second',1),report('third',2)]);
  expect(await workers[3]!.getStatus(id)).toBe('ABNORMAL');
  const http=vi.fn<typeof fetch>(async()=>Response.json({code:0,data:[]}));
  const clients=workers.map(observer=>new ProviderClient('justone','fixture',http,observer));
  await Promise.all(clients.map(client=>client.request(justOneSearch.douyin,{keyword:'test'},
    {signal:new AbortController().signal,timeoutMs:1000})));
  expect(http).toHaveBeenCalledTimes(workers.length);
  await vi.waitFor(async()=>expect(await workers[1]!.getStatus(id)).toBe('NORMAL'));
 });
 it('reserves one elon message per incident and recovery across eight maintenance workers',async()=>{
  const queuePrefix=workerConfig.queuePrefix+':notify:'+randomUUID();
  const url='http://127.0.0.1:4180/hooks/v1/huahuo-server/'+'k'.repeat(43)+'/elon/messages';
  const warn=vi.fn();
  const send=vi.fn<typeof fetch>(async()=>Response.json({deliveryId:'wh_fixture'}));
  const cfg={...loadConfig('worker',{...env,DATABASE_URL:process.env.TEST_DATABASE_WORKER_URL,
    WORKER_QUEUES:'maintenance',HUAHUO_MESSAGE_URL:url}),queuePrefix};
  const check=()=>Promise.all(Array.from({length:8},()=>createHealthNotifier(cfg,cache,warn,send)!(
    new ProviderStatus(queuePrefix,cache).health)));
  const health=new ProviderStatus(queuePrefix,cache).health;
  const id=endpointId({provider:'justone',path:justOneSearch.douyin,method:'GET'});
  const at=Date.now();
  await health.publish(id,{level:'UNHEALTHY_ZERO',at});
  await check();
  await health.publish(id,{level:'UNHEALTHY_ZERO',at:at+1});
  await check();
  expect(send).toHaveBeenCalledOnce();
  expect(send.mock.calls[0]![0]).toBe(url);
  expect(send.mock.calls[0]![1]!.body).toContain('1 个异常');
  expect(send.mock.calls[0]![1]!.body).toContain('orange-50');
  await health.publish(id,{level:'HEALTHY',at:at+2});
  await check();
  await check();
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[1]![1]!.body).toContain('1 个恢复');
  expect(send.mock.calls[1]![1]!.body).toContain('green-50');
  expect(warn).not.toHaveBeenCalled();
 });
 it('records individual collection attempts and preserves original prices across audited rate edits',async()=>{
  const base='/admin/api/v1/link-providers/calls';
  const url=base+'/rates';
  const path=justOneSearch.bilibili;
  const payload={path,unitPrice:'0.123456',revision:0};
  const set=(custom=headers())=>app.inject({method:'PUT',url,payload,headers:custom});
  const query=async (args:string)=>{
   const res=await app.inject({url:base+'?from=2020-01-01&to=2099-12-31&'+args,headers:{cookie:operatorCookie}});
   expect(res.statusCode,res.body).toBe(200);
   expect(res.headers['cache-control']).toBe('no-store');
   expect(res.body).not.toContain('never-persist');
   return res.json().data;
  };
  const warn=vi.fn();
  const ctx={signal:new AbortController().signal,startCall:collectionRecorder(workerPool,warn),origin:{page:1}};
  const args={keyword:'never-persist'};
  const jo=collectionRequest(new ProviderClient('justone','never-persist',async()=>Response.json({code:0,data:[]})));
  const tik=collectionRequest(new ProviderClient('tikhub','never-persist',async()=>Response.json({code:200,data:null})));
  const dataX=collectionRequest(new ProviderClient('dataxapi','never-persist',async()=>Response.json({
   code:'ok',data:{},meta:{result_status:'complete',billing:{amount:'0.020',currency:'USD'}},
  })));
  const dx=dataXSearch.douyin;
  const tikPath=tikHubCollection.douyinSearch;
  const joFilter='path='+encodeURIComponent(path);
  try {
   expect((await app.inject({url})).statusCode).toBe(401);
   expect((await set({...headers(),cookie:operatorCookie,'x-csrf-token':operatorCsrf})).statusCode).toBe(403);
   expect((await set({...headers(),'x-csrf-token':''})).statusCode).toBe(403);
   const rates=await app.inject({url,headers:headers()});
   expect(rates.statusCode).toBe(200);
   expect(rates.json().data).toHaveLength(24);
   expect(rates.json().data).toContainEqual(expect.objectContaining({path,unitPrice:'0.10',priceBasis:'reference',revision:0}));
   expect(rates.json().data).toContainEqual(expect.objectContaining({path:dx,unitPrice:'0.020',currency:'USD',comparisonOnly:false}));
   const comparison='/v1/bilibili/videos/get';
   expect(rates.json().data).toContainEqual(expect.objectContaining({path:comparison,comparisonOnly:true}));
   expect((await app.inject({method:'PUT',url,headers:headers(),payload:{...payload,path:comparison}})).statusCode).toBe(400);
   await dataX(dx,args,ctx);
   expect((await app.inject({method:'PUT',url,headers:headers(),payload:{...payload,path:dx,unitPrice:'0.018'}})).statusCode).toBe(200);
   await dataX(dx,args,ctx);
   const dxFilter='provider=dataxapi&path='+encodeURIComponent(dx);
   const dxReport=await query(dxFilter);
   expect(dxReport.totals).toMatchObject({calls:2,billable:2,unknown:0});
   expect(Number(dxReport.totals.estimatedCny)).toBe(0.266);
   expect((await query(dxFilter+'&view=details')).items).toMatchObject([
    {unitPrice:'0.018000',priceBasis:'manual',currency:'USD'},
    {unitPrice:'0.020000',priceBasis:'published',currency:'USD'},
   ]);
   await jo(path,args,ctx);
   expect((await set()).statusCode).toBe(200);
   expect((await set()).statusCode).toBe(409);
   await jo(path,args,ctx);
   const changed=await app.inject({method:'PUT',url,headers:headers(),payload:{...payload,revision:1,unitPrice:'0.2'}});
   expect(changed.statusCode).toBe(200);
   await jo(path,args,ctx);
   const report=await query(joFilter);
   expect(report.totals).toMatchObject({calls:3,billable:3,unpriced:0,unknown:0});
   expect(Number(report.totals.estimatedCny)).toBe(0.423456);
   expect(report.groups[0]).toMatchObject({unitPrice:null,multiplePrices:true,priceBasis:'mixed'});
   const first=await query(joFilter+'&view=details&limit=1');
   expect(first.items[0]).toMatchObject({unitPrice:'0.200000',priceBasis:'manual',currency:'CNY',module:'collection',page:1});
   expect(Date.parse(first.items[0].startedAt)).toBeGreaterThan(0);
   const rest=await query(joFilter+'&view=details&before='+first.next);
   expect(rest.items).toMatchObject([{unitPrice:'0.123456',priceBasis:'manual'},{unitPrice:'0.100000',priceBasis:'reference'}]);
   expect(rest.next).toBeNull();
   await expect(tik(tikPath,args,ctx,'POST')).rejects.toThrow();
   const failed=await query('path='+encodeURIComponent(tikPath)+'&outcome=failed&charge=estimated');
   expect(failed.totals).toMatchObject({calls:1,billable:1});
   expect(Number(failed.totals.estimatedCny)).toBe(0.07);
   expect(failed.groups[0].priceBasis).toBe('published');
   expect(warn).not.toHaveBeenCalled();
   const audit=await root.query("SELECT reason FROM admin_audit_events WHERE action='provider.rate.update' AND admin_id=$1",[adminIds[0]]);
   expect(audit.rows).toHaveLength(3);
  } finally {
   await root.query('DELETE FROM provider_calls WHERE path=ANY($1::text[])',[[path,tikPath,dx]]);
   await root.query('DELETE FROM provider_call_rates WHERE path=ANY($1::text[])',[[path,dx]]);
  }
 });
 it('applies App review list edits on the next anonymous request for exactly one platform and version', async () => {
  const api = await buildApiServer({config: loadConfig('api-server', {...env, DATABASE_URL:process.env.TEST_DATABASE_API_URL})});
  const url = '/api/v1/public/app-review-status';
  const status = async (clientplatform: string, clientversion: string) => {
   const res = await api.inject({url, headers:{clientplatform, clientversion, clienttype:'app', devicename:'Pixel%208'}});
   expect(res.statusCode, res.body).toBe(200);
   expect(res.headers['cache-control']).toBe('no-store');
   expect(res.json().success).toBe(true);
   return res.json().data.not_review_status;
  };
  const ios = (versions: string[]) => save('app-review', {'appReview.ios':versions});
  try {
   expect(await status('ios','1.0.1')).toBe(true);
   expect((await ios(['1.0.1+1'])).statusCode).toBe(400);
   expect((await ios(['1.0.1','1.1.0'])).statusCode).toBe(200);
   expect(await status('ios','1.0.1')).toBe(false);
   expect(await status('ios','1.0.10')).toBe(true);
   expect(await status('ios','1.0.0')).toBe(true);
   expect(await status('android','1.0.1')).toBe(true);
   expect((await save('app-review', {'appReview.android':['1.0.1']})).statusCode).toBe(200);
   expect((await ios(['1.1.0'])).statusCode).toBe(200);
   expect(await status('ios','1.0.1')).toBe(true);
   expect(await status('ios','1.1.0')).toBe(false);
   expect(await status('android','1.0.1')).toBe(false);
   expect((await api.inject({url})).statusCode).toBe(400);
   expect((await api.inject({url, headers:{clientplatform:'web',clientversion:'1.0.1'}})).statusCode).toBe(400);
  } finally {
   await api.close();
   expect((await save('app-review', {'appReview.ios':[], 'appReview.android':[]})).statusCode).toBe(200);
  }
 });
 it('keeps the manual link provider per source across executions, audits switches, and never fails over',async()=>{
  const route='/admin/api/v1/link-providers';
  const status=new ProviderStatus(workerConfig.queuePrefix,cache);
  const revision=(await get()).revision;
  const change=(version:number,provider:string,custom=headers())=>app.inject({
   url:route+'/douyin',method:'PUT',headers:custom,payload:{provider,revision:version},
  });
  const op={...headers(),cookie:operatorCookie,'x-csrf-token':operatorCsrf};
  expect((await app.inject({url:route})).statusCode).toBe(401);
  expect((await change(revision,'tikhub',op)).statusCode).toBe(403);
  expect((await change(revision,'tikhub',{...headers(),'x-csrf-token':'invalid'})).statusCode).toBe(403);
  expect((await change(revision,'tikhub')).statusCode).toBe(503);
  await status.publishConfigured(['justone','tikhub']);
  expect((await change(revision,'dataxapi')).statusCode).toBe(503);
  await status.publishConfigured(['justone','tikhub','dataxapi']);
  expect((await change(revision,'arbitrary')).statusCode).toBe(400);
  const cfg=loadConfig('worker',{...env,DATABASE_URL:process.env.TEST_DATABASE_WORKER_URL,
   JUSTONE_API_TOKEN:'fixture-justone',TIKHUB_API_TOKEN:'fixture-tikhub',DATAXAPI_KEY:'fixture-dataxapi'});
  let release!:()=>void,entered!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  const started=new Promise<void>(resolve=>{entered=resolve;});
  const fetchImpl=vi.fn<typeof fetch>(async ()=>new Response(null,{status:503})).mockImplementationOnce(async()=>{
   entered();
   await gate;
   return Response.json({code:0,data:{aweme_detail:{aweme_id:'123',aweme_type:68,desc:'原请求',images:[{url_list:['https://img.example/a.jpg']}]}}});
  });
  const extractor=createLinkExtractor(cfg,status.record,fetchImpl,createProviderClients(cfg,fetchImpl,status.health));
  const settings=new RuntimeSettings(workerPool,cfg);
  const execute=()=>extractor.resolve('https://www.douyin.com/video/123',AbortSignal.timeout(5000));
  const inflight=settings.run(execute);
  await Promise.race([started,inflight.then(()=>{throw Error('EXPECTED_ACTIVE_REQUEST');})]);
  const switched=await change(revision,'tikhub');
  try{
   expect(switched.statusCode,switched.body).toBe(200);
   expect((await change(revision,'justone')).statusCode).toBe(409);
   await settings.run(async()=>{
    expect(cfg.linkProviders).toMatchObject({douyin:'tikhub',wechat:'justone',bilibili:'justone',xiaohongshu:'justone'});
    await expect(execute()).rejects.toMatchObject({code:'LINK_PROVIDER_UNAVAILABLE'});
   });
  }finally{release();}
  expect(await inflight).toMatchObject({title:'原请求'});
  const probe=vi.fn<typeof fetch>(async input=>new URL(String(input)).host==='api.tikhub.io'
    ? Response.json({status:'degraded',checks:{process:'fixture-private'}})
    : new Response(null,{status:503}));
  await status.checkOfficial(probe);
  const info=await app.inject({url:route,headers:op});
  expect(info.statusCode,info.body).toBe(200);
  expect(info.body).not.toContain('fixture-');
  expect(info.json().data.endpoints).toContainEqual(expect.objectContaining({
   provider:'justone',source:'douyin',health:'NORMAL',level:'ERROR',
  }));
  expect(info.json().data.platformHealth.tikhub).toEqual({level:'DEGRADED',checked:expect.any(Number)});
  expect(probe).toHaveBeenCalledTimes(15);
  expect(info.json().data.operations).toContainEqual(expect.objectContaining({
   provider:'justone',path:justOneSearch.douyin,level:'ERROR',health:'UNKNOWN',
  }));
  expect(info.json().data.sources).toContainEqual(expect.objectContaining({id:'wechat_channels',selected:'justone'}));
  expect(info.json().data.endpoints.filter((e:{provider:string;level:string|null})=>e.provider==='tikhub'&&e.level===null)).toHaveLength(6);
  expect(info.json().data.sources).toContainEqual(expect.objectContaining({id:'douyin',selected:'tikhub'}));
  expect(info.json().data.endpoints).toContainEqual(expect.objectContaining({provider:'tikhub',outcome:'failed'}));
  const audit=await root.query("SELECT reason FROM admin_audit_events WHERE action='configuration.update' AND trace_id=$1",[switched.json().traceId]);
  expect(JSON.parse(audit.rows[0].reason)).toMatchObject({before:{'linkProvider.douyin':'justone'},after:{'linkProvider.douyin':'tikhub'}});
  expect(info.json().data.providers.dataxapi).toBe('DataXAPI');
  expect(info.json().data.sources.filter((s:{available:string[]})=>s.available.includes('dataxapi'))).toHaveLength(5);
  const third=await change(switched.json().data.revision,'dataxapi');
  expect(third.statusCode,third.body).toBe(200);
  fetchImpl.mockResolvedValueOnce(Response.json({code:'ok',meta:{result_status:'complete'},
   data:{item:{type:'image',id:'123',text:'新请求',images:['https://img.example/new.jpg']}}}));
  await expect(settings.run(execute)).resolves.toMatchObject({title:'新请求'});
  expect((await app.inject({url:route,headers:op})).json().data.endpoints).toContainEqual(
   expect.objectContaining({provider:'dataxapi',source:'douyin',outcome:'success'}));
  expect((await change(third.json().data.revision,'justone')).statusCode).toBe(200);
  await expect(settings.run(execute)).rejects.toMatchObject({code:'LINK_PROVIDER_UNAVAILABLE'});
  expect(fetchImpl.mock.calls.map(([url])=>new URL(String(url)).hostname)).toEqual(['api.justoneapi.com','api.tikhub.io','api.dataxapi.com','api.justoneapi.com']);
 });
 it('only offers supported original-link providers with Worker credentials and enforces the dedicated write path',async()=>{
  const route='/admin/api/v1/link-providers';
  const status=new ProviderStatus(workerConfig.queuePrefix,cache);
  const revision=(await get()).revision;
  const op={...headers(),cookie:operatorCookie,'x-csrf-token':operatorCsrf};
  const change=(source:string,provider:string,custom=headers())=>app.inject({
   url:route+'/access/'+source,method:'PUT',headers:custom,payload:{provider,revision},
  });
  await status.publishConfigured(['justone','dataxapi']);
  const info=await app.inject({url:route,headers:op});
  expect(info.statusCode,info.body).toBe(200);
  expect(info.json().data.sources).toContainEqual(expect.objectContaining({id:'xiaohongshu',available:['justone','dataxapi']}));
  expect(info.json().data.accessSources).toEqual(expect.arrayContaining([
   expect.objectContaining({id:'xiaohongshu',mode:'lookup',selected:'justone',available:['justone'],lastCall:null}),
   expect.objectContaining({id:'douyin',mode:'local-first',selected:'justone',available:['justone']}),
   expect.objectContaining({id:'bilibili',mode:'local',selected:null,available:[]}),
   expect.objectContaining({id:'wechat',mode:'original',selected:null,available:[]}),
   expect.objectContaining({id:'wechat_channels',mode:'unverified',selected:null,available:[]}),
  ]));
  expect((await change('xiaohongshu','justone',op)).statusCode).toBe(403);
  expect((await change('xiaohongshu','justone',{...headers(),'x-csrf-token':'invalid'})).statusCode).toBe(403);
  expect((await change('xiaohongshu','tikhub')).statusCode).toBe(503);
  for(const id of ['xiaohongshu','douyin'])expect((await change(id,'dataxapi')).statusCode).toBe(400);
  for(const id of ['bilibili','wechat','wechat_channels'])expect((await change(id,'justone')).statusCode).toBe(400);
  expect((await save('link-providers',{'externalLinkProvider.xiaohongshu':'tikhub'},revision)).statusCode).toBe(400);
  expect((await get()).revision).toBe(revision);
 });
 it('keeps DataXAPI imports independent from TikHub original links through switches, failures and rollback',async()=>{
  const route='/admin/api/v1/link-providers';
  const status=new ProviderStatus(workerConfig.queuePrefix,cache);
  await status.publishConfigured(['justone','tikhub','dataxapi']);
  const cfg=loadConfig('worker',{...env,DATABASE_URL:process.env.TEST_DATABASE_WORKER_URL,
   JUSTONE_API_TOKEN:'fixture-justone',TIKHUB_API_TOKEN:'fixture-tikhub',DATAXAPI_KEY:'fixture-dataxapi'});
  const settings=new RuntimeSettings(workerPool,cfg);
  const itemId='697c0eee000000000a03c308';
  const target={platform:'xiaohongshu',itemId,title:'原始标题',sourceUrl:'https://www.xiaohongshu.com/explore/'+itemId,scope:'public'} as const;
  const http=vi.fn<typeof fetch>()
   .mockResolvedValueOnce(Response.json({code:'ok',meta:{result_status:'complete'},
    data:{item:{id:itemId,type:'image',title:target.title,images:['https://img.example/note.jpg']}}}))
   .mockResolvedValueOnce(Response.json({code:200,data:{note_list:[{id:itemId,title:target.title}]}}))
   .mockResolvedValueOnce(Response.json({code:200,data:{items:[{id:itemId,note_card:{note_id:itemId},xsec_token:'fixture-tik'}]}}))
   .mockResolvedValueOnce(new Response(null,{status:503}))
   .mockResolvedValueOnce(Response.json({code:0,data:[{note_list:[{id:itemId,title:target.title}]}]}))
   .mockResolvedValueOnce(Response.json({code:0,data:{items:[{model_type:'note',note:{id:itemId,xsec_token:'fixture-one'}}]}}));
  const extractor=createLinkExtractor(cfg,status.record,http);
  const lookup=createLinkProvider(cfg,http,status.recordAccess);
  const open=()=>lookup(target,AbortSignal.timeout(3000));
  const change=(kind:'import'|'access',provider:string,revision:number)=>app.inject({
   url:route+(kind==='access'?'/access':'')+'/xiaohongshu',method:'PUT',headers:headers(),payload:{provider,revision},
  });
  const read=async()=>{
   const result=await app.inject({url:route,headers:{cookie:operatorCookie}});
   expect(result.statusCode,result.body).toBe(200);
   expect(result.body).not.toMatch(/fixture-|xsec_token|原始标题/);
   return result.json().data;
  };
  const initial=await read();
  const switched=await change('access','tikhub',initial.revision);
  expect(switched.statusCode,switched.body).toBe(200);
  expect((await change('import','dataxapi',initial.revision)).statusCode).toBe(409);
  const audit=await root.query("SELECT reason FROM admin_audit_events WHERE action='configuration.update' AND trace_id=$1",[switched.json().traceId]);
  expect(JSON.parse(audit.rows[0].reason)).toMatchObject({category:'link-providers',
   before:{'externalLinkProvider.xiaohongshu':'justone'},after:{'externalLinkProvider.xiaohongshu':'tikhub'}});
  const imported=await change('import','dataxapi',switched.json().data.revision);
  expect(imported.statusCode,imported.body).toBe(200);
  expect((await change('access','justone',switched.json().data.revision)).statusCode).toBe(409);
  await settings.run(async()=>{
   expect(cfg.linkProviders?.xiaohongshu).toBe('dataxapi');
   expect(cfg.externalLinkProviders).toMatchObject({xiaohongshu:'tikhub',douyin:'justone'});
   await expect(extractor.resolve(target.sourceUrl,AbortSignal.timeout(3000))).resolves.toMatchObject({title:target.title});
   await expect(open()).resolves.toContain('xsec_token=fixture-tik');
  });
  const info=await read();
  expect(info.sources).toContainEqual(expect.objectContaining({id:'xiaohongshu',selected:'dataxapi'}));
  expect(info.accessSources).toContainEqual(expect.objectContaining({id:'xiaohongshu',selected:'tikhub',
   available:['justone','tikhub'],lastCall:{provider:'tikhub',outcome:'success',called:expect.any(Number)}}));
  expect(info.endpoints).toContainEqual(expect.objectContaining({source:'xiaohongshu',provider:'dataxapi',outcome:'success'}));
  await settings.run(async()=>{
   const reset=await change('access','justone',info.revision);
   expect(reset.statusCode,reset.body).toBe(200);
   // A switch is visible on the next execution only. A failed call never invokes a second vendor.
   expect(cfg.externalLinkProviders?.xiaohongshu).toBe('tikhub');
   await expect(open()).resolves.toBeUndefined();
  });
  const after=await read();
  expect(after.accessSources).toContainEqual(expect.objectContaining({id:'xiaohongshu',selected:'justone',
   lastCall:{provider:'tikhub',outcome:'failed',called:expect.any(Number)}}));
  expect(after.sources).toContainEqual(expect.objectContaining({id:'xiaohongshu',selected:'dataxapi'}));
  await expect(settings.run(open)).resolves.toContain('xsec_token=fixture-one');
  expect(http.mock.calls.map(([url])=>new URL(String(url)).hostname))
   .toEqual(['api.dataxapi.com','api.tikhub.io','api.tikhub.io','api.tikhub.io','api.justoneapi.com','api.justoneapi.com']);
  expect((await change('import','justone',after.revision)).statusCode).toBe(200);
  const stored=(await root.query('SELECT "values" FROM runtime_configuration WHERE singleton=true')).rows[0].values;
  expect(stored).not.toHaveProperty(['externalLinkProvider.xiaohongshu']);
  expect(stored).not.toHaveProperty(['linkProvider.xiaohongshu']);
 });
 it('moves existing routes to one configuration without losing choices or permitting a second writer',async()=>{
  const tx=await root.connect();
  const sql=await readFile('migrations/0099_provider_routes.sql','utf8');
  const choice={search:'justone',detail:'tikhub',fallback:'justone',media:'tikhub'};
  try {
   await tx.query('BEGIN');
   await tx.query('ALTER TABLE collection_config DROP CONSTRAINT collection_config_schedule_only');
   await tx.query(`UPDATE collection_config SET platforms=jsonb_set(platforms,'{bilibili,providers}',$1)`,[choice]);
   const previous={'linkProvider.bilibili':'dataxapi','externalLinkProvider.douyin':'tikhub'};
   await tx.query('UPDATE runtime_configuration SET "values"=$1',[previous]);
   await tx.query(sql);
   const row=(await tx.query('SELECT platforms,"values" FROM collection_config CROSS JOIN runtime_configuration')).rows[0];
   expect(row.values).toEqual({...previous,'collectionProvider.bilibili':choice});
   expect(row.platforms.bilibili).not.toHaveProperty('providers');
   expect(validateValues(row.values,adminConfig)).toMatchObject(row.values);
   await tx.query('ALTER TABLE collection_config DROP CONSTRAINT collection_config_schedule_only');
   await tx.query(`UPDATE collection_config SET platforms=jsonb_set(platforms,'{douyin,providers}',$1)`,[choice]);
   await expect(tx.query(sql)).rejects.toThrow('Invalid or conflicting');
  } finally {await tx.query('ROLLBACK');tx.release();}
 });
 it('isolates collection writes, credentials, audits and per-module counters for the same physical API',async()=>{
  const status=new ProviderStatus(workerConfig.queuePrefix,cache);
  const url='/admin/api/v1/link-providers';
  const read=async()=> (await app.inject({url,headers:headers()})).json().data;
  const {revision,sources,accessSources,collectionSources}=await read();
  const op={...headers(),cookie:operatorCookie,'x-csrf-token':operatorCsrf};
  const choice={search:'dataxapi',detail:'tikhub',fallback:'justone',media:'tikhub',autoSwitch:true};
  const write=(providers:unknown,custom=headers(),version=revision,platform='bilibili')=>app.inject({
   url:url+'/collection/'+platform,method:'PUT',headers:custom,payload:{providers,revision:version},
  });
  await status.publishConfigured(['justone','tikhub','dataxapi']);
  expect((await write(choice,op)).statusCode).toBe(403);
  expect((await write(choice,{...headers(),'x-csrf-token':'bad'})).statusCode).toBe(403);
  expect((await write(choice)).statusCode).toBe(503);
  await status.publishConfigured(['justone'],'collection');
  expect((await write(choice)).statusCode).toBe(503);
  await status.publishConfigured(['justone','tikhub'],'collection');
  expect((await write(choice)).statusCode).toBe(503);
  await status.publishConfigured(['justone','tikhub','dataxapi'],'collection');
  for(const invalid of [{...choice,media:null},{...choice,media:'dataxapi'},{...choice,fallback:'tikhub'},
   {...choice,autoSwitch:'true'},{...choice,autoSwitch:1},{...choice,autoSwitch:null},
   {...choice,url:'https://invalid.test'},{}])expect((await write(invalid)).statusCode).toBe(400);
  expect((await write(choice,headers(),revision,'wechat')).statusCode).toBe(400);
  expect((await save('link-providers',{'collectionProvider.bilibili':choice},revision)).statusCode).toBe(400);
  const saved=await write(choice);
  expect(saved.statusCode,saved.body).toBe(200);
  expect((await write(choice)).statusCode).toBe(409);
  const after=await read();
  expect(after).toMatchObject({sources,accessSources,revision:revision+1});
  expect(after.operations).toContainEqual(expect.objectContaining({module:'collection',source:'bilibili',capability:'media'}));
  expect(after.collectionSources).toContainEqual({platform:'bilibili',providers:choice});
  const audit=(await root.query("SELECT reason FROM admin_audit_events WHERE trace_id=$1 AND action='configuration.update'",[saved.json().traceId])).rows;
  expect(JSON.parse(audit[0].reason)).toMatchObject({after:{'collectionProvider.bilibili':choice}});
  const initial=collectionSources.find((item:{platform:string})=>item.platform==='bilibili');
  expect((await write({...initial.providers,autoSwitch:false},headers(),after.revision)).statusCode).toBe(200);
  expect((await root.query('SELECT "values" FROM runtime_configuration')).rows[0].values).not.toHaveProperty(['collectionProvider.bilibili']);
  const metrics=new ProviderStatus(workerConfig.queuePrefix+':isolated',cache);
  const path='/api/xiaohongshu/search-note/v2';
  const registry=createCollectionRegistry({...workerConfig,justOneApiToken:'test-token'},
   async()=>Response.json({code:0,data:{items:[],has_more:false}}),metrics.recordCollection);
  const adapter=registry.adapters.justone!;
  const input={platform:'xiaohongshu',keyword:'sensitive-keyword',page:1,tagId:'test',offset:0,limit:20} as const;
  const signal=new AbortController().signal;
  await Promise.all(Array.from({length:3},()=>adapter.search!(input,{signal})));
  await expect(adapter.search!(input,{signal,beforeRequest:async()=>{throw Error('no budget');}})).rejects.toThrow();
  metrics.recordAccess('xiaohongshu','justone',path,'failed',120);
  metrics.recordCollection(path+'?token=secret','success',1);
  const info=await metrics.report();
  expect(info.operations).toContainEqual(expect.objectContaining({module:'collection',path,
   today:expect.objectContaining({calls:3,success:3,failed:0})}));
  expect(info.operations).toContainEqual(expect.objectContaining({module:'access',path,
   today:expect.objectContaining({calls:1,success:0,failed:1,averageMs:120})}));
  expect(JSON.stringify(info)).not.toMatch(/sensitive-keyword|test-token|token=secret/);
 });
 it('applies Admin recall updates to public and internal RAG with one stable snapshot per request',async()=>{
  const cfg=loadConfig('api-server',{...env,DATABASE_URL:process.env.TEST_DATABASE_API_URL});
  const userId=await insertFixtureUser(root),bearer=await insertFixtureSession(root,userId);
  const previous=(await root.query('SELECT "values" FROM runtime_configuration WHERE singleton=true')).rows[0].values;
  let release!:()=>void,entered!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;}),started=new Promise<void>(resolve=>{entered=resolve;});
  const observations:Array<{query:string;candidates:number;revision:number|undefined}>=[];
  const spy=vi.spyOn(RagQueryService.prototype,'query').mockImplementation(async(_scope,input)=>{
   observations.push({query:input.query,candidates:cfg.milvus.bm25Candidates,revision:currentRuntimeConfig()?.runtimeRevision});
   if(input.query==='held'){entered();await gate;expect(cfg.milvus.bm25Candidates).toBe(7);}
   return {mode:'keyword',query:input.query,results:[]};
  });
  const api=await buildApiServer({config:cfg});
  const request=(url:string,query='snapshot')=>api.inject({method:'POST',url,headers:fixtureScopeHeaders(bearer),payload:{query,mode:'keyword'}});
  let held:ReturnType<typeof request>|undefined;
  try{
   expect((await save('rag',{'rag.bm25Candidates':7})).statusCode).toBe(200);
   for(const url of ['/api/v1/rag/query','/api/v1/kb/content-assets/query','/internal/v1/rag/query'])expect((await request(url)).statusCode).toBe(200);
   expect((await request('/api/v1/kb/documents/query')).statusCode).toBe(404);
   expect(observations).toHaveLength(3);expect(observations.every(o=>o.candidates===7&&typeof o.revision==='number')).toBe(true);
   held=request('/internal/v1/rag/query','held');void held.then(()=>undefined);await started;
   expect((await save('rag',{'rag.bm25Candidates':11})).statusCode).toBe(200);
   for(const url of ['/api/v1/rag/query','/internal/v1/rag/query'])expect((await request(url,'next')).statusCode).toBe(200);
   expect(observations.filter(o=>o.query==='next').every(o=>o.candidates===11)).toBe(true);
   release();expect((await held).statusCode).toBe(200);
  }finally{release();await held;spy.mockRestore();await api.close();await root.query('UPDATE runtime_configuration SET "values"=$1,revision=revision+1 WHERE singleton=true',[JSON.stringify(previous)]);}
 });
 it('requires admin sessions, denies App Bearer and isolates the API role',async()=>{
  expect((await app.inject({url:'/admin/api/v1/configuration',headers:{authorization:'Bearer app-token'}})).statusCode).toBe(401);
  const cfg=loadConfig('api-server',{...env,DATABASE_URL:process.env.TEST_DATABASE_API_URL});const api=await buildApiServer({config:cfg});
  try{expect((await api.inject('/admin/api/v1/configuration')).statusCode).toBe(404);}finally{await api.close();}
  const r=await app.inject({url:'/admin/api/v1/processing-nodes',headers:{cookie:operatorCookie}});expect(r.statusCode).toBe(200);
  expect(r.json().data.items).toEqual([]);
 });
 it('reads the expiring ASR snapshot with an operator session and distinguishes missing from unreadable status', async () => {
  const url = '/admin/api/v1/asr/compute-status';
  const request = () => app.inject({ url, headers: { cookie: operatorCookie } });
  const key = `${adminConfig.queuePrefix}:asr:compute-status:v1`;
  const status = new ComputeStatusCache(adminConfig.queuePrefix, cache);
  const snapshot = {
   state: 'standby', target: { kind: 'ack-node-pool', device: 'cpu', regionId: 'cn-beijing', clusterId: 'cfixture', nodePoolId: 'npfixture', name: 'nodepool-cpu' },
   nodes: { actual: 0, desired: 0 }, queued: 0, active: 0, submissionSlots: null, releaseEligibleAt: null, observedAt: Date.now(),
  } as const;
  try {
   expect((await request()).json().data).toEqual({ snapshot: null });
   await status.publish(snapshot);
   expect(await cache.ttl(key)).toBeGreaterThan(0);
   const result = await request();
   expect(result.statusCode, result.body).toBe(200);
   expect(result.headers['cache-control']).toBe('no-store');
   expect(result.json().data).toEqual({ snapshot });
   await cache.set(key, '{"credentials":"not-for-admin"}', 'EX', 60);
   const failure = await request();
   expect(failure.statusCode).toBe(503);
   expect(failure.json().error.code).toBe('ASR_COMPUTE_STATUS_UNAVAILABLE');
   expect(failure.body).not.toContain('not-for-admin');
  } finally { await cache.del(key); }
 });
 it('requires live dual capacity and a superadmin to switch ASR policy with audit and revision protection', async () => {
  const status = new ComputeStatusCache(adminConfig.queuePrefix, cache);
  const key = adminConfig.queuePrefix + ':asr:acs-status:v1';
  const url = '/admin/api/v1/asr/compute-status';
  const read = () => app.inject({url,headers:{cookie:operatorCookie}});
  const patch = {'asr.computePolicy':'ack-cpu'};
  const gpu = {namespace:'asr-test',models:['A10','L20'],candidateCount:3,batchSize:2,scheduleTimeoutSeconds:45,
   startupTimeoutSeconds:600,idleMs:10000,ackFallback:true,state:'standby',queued:0,active:0,releasing:0,observedAt:Date.now()} as const;
  const before = await get();
  expect(before.values['asr.computePolicy']).toBe('gpu-first');
  try {
   expect((await save('asr',patch)).statusCode).toBe(503);
   await status.publishGpu({...gpu,models:[...gpu.models],observedAt:Date.now()-61_000});
   expect((await read()).json().data).not.toHaveProperty('gpu');
   expect((await save('asr',patch)).statusCode).toBe(503);
   await status.publishGpu({...gpu, models:[...gpu.models],ackFallback:false});
   expect((await save('asr',patch)).statusCode).toBe(503);
   await status.publishGpu({...gpu,models:[...gpu.models]});
   expect(await cache.ttl(key)).toBeGreaterThan(0);
   expect((await read()).json().data).toMatchObject({snapshot:null,gpu});
   const ackKey = adminConfig.queuePrefix + ':asr:compute-status:v1';
   await cache.set(ackKey,'{"private":"invalid"}','EX',60);
   try { expect((await read()).json().data).toMatchObject({snapshot:null,gpu,ackUnavailable:true}); }
   finally { await cache.del(ackKey); }
   expect((await app.inject({url:'/admin/api/v1/document-parser/compute-status',headers:{cookie:operatorCookie}})).json().data).not.toHaveProperty('gpu');
   expect((await save('asr',patch,undefined,{cookie:operatorCookie,origin:env.ADMIN_PUBLIC_BASE_URL,'x-csrf-token':operatorCsrf})).statusCode).toBe(403);
   expect((await save('asr',{'asr.computePolicy':'acs-cpu'})).statusCode).toBe(400);
   expect((await save('features',patch)).statusCode).toBe(400);
   const saved=await save('asr',patch,before.revision);
   expect(saved.statusCode,saved.body).toBe(200);
   expect((await get()).values['asr.computePolicy']).toBe('ack-cpu');
   expect((await save('asr',patch,before.revision)).statusCode).toBe(409);
   const audit=await root.query("SELECT reason FROM admin_audit_events WHERE action='configuration.update' AND trace_id=$1",[saved.json().traceId]);
   expect(JSON.parse(audit.rows[0].reason)).toMatchObject({category:'asr',before:{'asr.computePolicy':'gpu-first'},after:patch});
   expect((await save('asr',{'asr.computePolicy':'gpu-first'})).statusCode).toBe(200);
   expect((await root.query('SELECT "values" FROM runtime_configuration')).rows[0].values).not.toHaveProperty(['asr.computePolicy']);
   await cache.set(key, JSON.stringify({...gpu,apiToken:'sensitive-fixture'}),'EX',60);
   const invalid=await read();
   expect(invalid.body).not.toContain('sensitive-fixture');
   expect(invalid.json().data).toMatchObject({gpuUnavailable:true});
   expect((await save('asr',patch)).statusCode).toBe(503);
  } finally { await cache.del(key); }
 });
 it('validates CSRF, current role, typed bounds, categories and secret-free complete parameters',async()=>{
  expect((await save('tasks',{'tasks.maxAttempts':4},undefined,{cookie:superCookie,origin:env.ADMIN_PUBLIC_BASE_URL,'x-csrf-token':'bad'})).statusCode).toBe(403);
  expect((await save('tasks',{'tasks.maxAttempts':4},undefined,{cookie:operatorCookie,origin:env.ADMIN_PUBLIC_BASE_URL,'x-csrf-token':operatorCsrf})).statusCode).toBe(403);
  for(const[category,patch]of [ ['tasks',{'tasks.maxAttempts':99}],['tasks',{'storage.quotaBytes':4096}],['features',{'secret':'no'}],['document',{'document.mode':'async'}],['document',{'document.parameters':{api_key:'must-not-persist'}}] ] as const){
   const r=await save(category,patch);expect(r.statusCode,r.body).toBe(400);expect(r.body).not.toContain('must-not-persist');
  }
 });
 it('uses compare-and-swap and records before/after audits in the same transaction',async()=>{
  const old=await get();const both=await Promise.all([save('tasks',{'tasks.maxAttempts':4},old.revision),save('tasks',{'tasks.maxAttempts':5},old.revision)]);
  expect(both.map(r=>r.statusCode).sort()).toEqual([200,409]);
  const audits=(await root.query("SELECT reason FROM admin_audit_events WHERE action='configuration.update' AND trace_id=$1",[both.find(r=>r.statusCode===200)!.json().traceId])).rows;
  expect(audits).toHaveLength(1);expect(JSON.parse(audits[0].reason)).toMatchObject({category:'tasks',before:{'tasks.maxAttempts':3}});
  const view=await get();expect(view.definitions.map((d:{category:string})=>d.category)).toEqual(expect.arrayContaining(['tasks','rag','storage','billing','features']));
  expect(JSON.stringify(view)).not.toContain('password_hash');
  // New readers provide the default without storing an unknown key for older readers.
  const persisted={...view.values};delete persisted['imageInterpretation.prompt'];delete persisted['asr.computePolicy'];
  delete persisted['appReview.ios'];delete persisted['appReview.android'];
  for(const key of [GRAPH_CONCURRENCY_KEY,VOICEPRINT_CONCURRENCY_KEY,SCHEDULER_INTERVAL_KEY])if(persisted[key]===null)delete persisted[key];
  for(const source of sourceIds){delete persisted[providerKey(source)];delete persisted['collectionProvider.'+source];}
  for(const source of lookupSources)delete persisted[externalLinkProviderKey(source)];
  expect((await root.query('SELECT "values" FROM runtime_configuration WHERE singleton=true')).rows[0].values).toEqual(persisted);
 });
 it('exposes the actual database connection budget and audits bounded live concurrency overrides',async()=>{
  const initial=await get();
  expect(initial.definitions.filter((field:{capacity?:unknown})=>field.capacity)).toHaveLength(11);
  expect(initial.capacityBoundaries.find((item:{id:string})=>item.id==='database-server')).toMatchObject({
   value:expect.stringContaining('普通连接'),
  });
  const keys=[GRAPH_CONCURRENCY_KEY,VOICEPRINT_CONCURRENCY_KEY,SCHEDULER_INTERVAL_KEY];
  expect(keys.map(key=>initial.values[key])).toEqual([null,null,null]);
  expect((await save('tasks',{[GRAPH_CONCURRENCY_KEY]:501})).statusCode).toBe(400);
  expect((await save('tasks',{[VOICEPRINT_CONCURRENCY_KEY]:2},undefined,
   {cookie:operatorCookie,origin:env.ADMIN_PUBLIC_BASE_URL,'x-csrf-token':operatorCsrf})).statusCode).toBe(403);
  const values={[GRAPH_CONCURRENCY_KEY]:4,[VOICEPRINT_CONCURRENCY_KEY]:2,[SCHEDULER_INTERVAL_KEY]:300};
  const updated=await save('tasks',values,initial.revision);
  expect(updated.statusCode,updated.body).toBe(200);
  expect(updated.json().data.values).toMatchObject(values);
  expect((await root.query('SELECT "values" FROM runtime_configuration WHERE singleton=true')).rows[0].values).toMatchObject(values);
  await new RuntimeSettings(workerPool,workerConfig).run(async()=>{
   expect(currentRuntimeConfig()).toMatchObject({assetGraphConcurrency:4,schedulerIntervalMs:300});
  });
  const audit=(await root.query("SELECT reason FROM admin_audit_events WHERE action='configuration.update' AND trace_id=$1",[updated.json().traceId])).rows[0];
  expect(JSON.parse(audit.reason)).toMatchObject({category:'tasks',after:values});
  const reset=await save('tasks',Object.fromEntries(keys.map(key=>[key,null])));
  expect(reset.statusCode,reset.body).toBe(200);
  const stored=(await root.query('SELECT "values" FROM runtime_configuration WHERE singleton=true')).rows[0].values;
  for(const key of keys)expect(stored).not.toHaveProperty([key]);
  await new RuntimeSettings(workerPool,workerConfig).run(async()=>{
   expect(currentRuntimeConfig()?.assetGraphConcurrency).toBe(workerConfig.assetGraphConcurrency);
  });
 });
 it('saves one image prompt immediately through existing Admin configuration',async()=>{
  const before=await get();
  expect(before.definitions.find((d:{key:string})=>d.key==='imageInterpretation.prompt')).toMatchObject({type:'text',max:10000});
  const prompt='请提取图中文字。\n保持表格结构。';
  const saved=await save('features',{'imageInterpretation.prompt':prompt},before.revision);
  expect(saved.statusCode,saved.body).toBe(200);
  expect((await get()).values['imageInterpretation.prompt']).toBe(prompt);
  await new RuntimeSettings(adminPool,adminConfig).run(async()=>{expect(currentRuntimeConfig()?.imageInterpretationPrompt).toBe(prompt);});
  expect((await save('features',{'imageInterpretation.prompt':' '})).statusCode).toBe(400);
  expect((await save('features',{'imageInterpretation.prompt':'forbidden'},undefined,{cookie:operatorCookie,origin:env.ADMIN_PUBLIC_BASE_URL,'x-csrf-token':operatorCsrf})).statusCode).toBe(403);
  expect((await root.query('SELECT "values" FROM runtime_configuration')).rows[0].values['imageInterpretation.prompt']).toBe(prompt);
  expect((await save('features',{'imageInterpretation.prompt':before.values['imageInterpretation.prompt']})).statusCode).toBe(200);
  expect((await root.query('SELECT "values" FROM runtime_configuration')).rows[0].values).not.toHaveProperty(['imageInterpretation.prompt']);
 });
 it('keeps a consistent per-request snapshot across concurrent edits and refreshes subsequent work',async()=>{
  await save('tasks',{'tasks.maxAttempts':4});const settings=new RuntimeSettings(workerPool,workerConfig);
  let release!:()=>void;let entered!:()=>void;const gate=new Promise<void>(r=>release=r),start=new Promise<void>(r=>entered=r);
  const first=settings.run(async()=>{expect(workerConfig.taskPolicy.maxAttempts).toBe(4);entered();await gate;expect(workerConfig.taskPolicy.maxAttempts).toBe(4);return currentRuntimeConfig()!.runtimeRevision;});
  await start;await save('tasks',{'tasks.maxAttempts':6});
  const second=await settings.run(async()=>{expect(workerConfig.taskPolicy.maxAttempts).toBe(6);return workerConfig.runtimeRevision;});
  release();expect(await first).toBeLessThan(second);expect(currentRuntimeConfig()).toBeUndefined();expect(workerConfig.taskPolicy.maxAttempts).toBe(3);
 });
 it('edits the database drain budget and persists the validated current registry',async()=>{
  const original=(await root.query('SELECT "values" FROM runtime_configuration WHERE singleton=true')).rows[0].values;
  try{
   const response=await save('deployment',{'deployment.drainTimeoutMs':900000});expect(response.statusCode,response.body).toBe(200);
   expect(app.drainTimeoutSnapshotMs()).toBe(900000);
   expect(await app.readDrainTimeoutMs()).toBe(900000);
   const expected=validateValues({...original,'deployment.drainTimeoutMs':900000},adminConfig);
   delete expected['imageInterpretation.prompt'];delete expected['asr.computePolicy'];
  delete expected['appReview.ios'];delete expected['appReview.android'];
   for(const key of [GRAPH_CONCURRENCY_KEY,VOICEPRINT_CONCURRENCY_KEY,SCHEDULER_INTERVAL_KEY])if(expected[key]===null)delete expected[key];
   for(const source of sourceIds){delete expected[providerKey(source)];delete expected['collectionProvider.'+source];}
   for(const source of lookupSources)delete expected[externalLinkProviderKey(source)];
   expect((await root.query('SELECT "values" FROM runtime_configuration WHERE singleton=true')).rows[0].values).toEqual(expected);
   expect((await save('deployment',{'deployment.drainTimeoutMs':599999})).statusCode).toBe(400);
   expect((await save('deployment',{'deployment.drainTimeoutMs':600000},undefined,{cookie:operatorCookie,origin:env.ADMIN_PUBLIC_BASE_URL,'x-csrf-token':operatorCsrf})).statusCode).toBe(403);
  }finally{await root.query('UPDATE runtime_configuration SET "values"=$1,revision=revision+1 WHERE singleton=true',[JSON.stringify(original)]);}
 });
 it.each(['tasks.futureOptional','$schemaVersion','tasks.downloadTimeoutMs','storage.maxSourceBytes'])('rejects unknown stored key %s without executing work or overwriting it',async key=>{
  const original=(await root.query('SELECT "values" FROM runtime_configuration WHERE singleton=true')).rows[0].values;
  const stored={...original,[key]:1};
  const settings=new RuntimeSettings(workerPool,workerConfig),execute=vi.fn(async()=>undefined);
  try{
   const state=(await root.query('UPDATE runtime_configuration SET "values"=$1,revision=revision+1 WHERE singleton=true RETURNING revision',[JSON.stringify(stored)])).rows[0];
   await expect(settings.load()).rejects.toMatchObject({code:'CONFIGURATION_KEY_UNKNOWN'});
   await expect(settings.run(execute)).rejects.toMatchObject({code:'CONFIGURATION_KEY_UNKNOWN'});expect(execute).not.toHaveBeenCalled();
   expect((await app.inject('/health/ready')).statusCode).toBe(503);expect((await app.inject('/health/live')).statusCode).toBe(200);
   const view=await app.inject({url:'/admin/api/v1/configuration',headers:{cookie:superCookie}});expect(view.statusCode,view.body).toBe(400);
   const rejected=await save('tasks',{'tasks.maxAttempts':5},Number(state.revision));expect(rejected.statusCode,rejected.body).toBe(400);
   expect(rejected.json().error.code).toBe('CONFIGURATION_KEY_UNKNOWN');
   const unchanged=(await root.query('SELECT revision,"values" FROM runtime_configuration WHERE singleton=true')).rows[0];
   expect(unchanged).toEqual({revision:state.revision,values:stored});
   expect((await root.query("SELECT count(*)::int AS n FROM admin_audit_events WHERE action='configuration.update' AND trace_id=$1",[rejected.json().traceId])).rows[0].n).toBe(0);
  }finally{await root.query('UPDATE runtime_configuration SET "values"=$1,revision=revision+1 WHERE singleton=true',[JSON.stringify(original)]);}
  expect((await app.inject('/health/ready')).statusCode).toBe(200);
 });
 it('fails readiness for invalid known values and forbidden secrets',async()=>{
  const original=(await root.query('SELECT "values" FROM runtime_configuration WHERE singleton=true')).rows[0].values;
  const settings=new RuntimeSettings(workerPool,workerConfig),execute=vi.fn(async()=>undefined);
  try{
   for(const [patch,code] of [[{'tasks.maxAttempts':99},'CONFIGURATION_INVALID'],[{'tasks.futureOptional':{apiKey:'must-not-persist'}},'CONFIGURATION_SECRET_FORBIDDEN']] as const){
    await root.query('UPDATE runtime_configuration SET "values"=$1,revision=revision+1 WHERE singleton=true',[JSON.stringify({...original,...patch})]);
    await expect(settings.run(execute)).rejects.toMatchObject({code});
    const response=await app.inject('/health/ready');expect(response.statusCode,response.body).toBe(503);expect(response.body).not.toContain('must-not-persist');
    expect((await app.inject('/health/live')).statusCode).toBe(200);
   }
   expect(execute).not.toHaveBeenCalled();
  }finally{await root.query('UPDATE runtime_configuration SET "values"=$1,revision=revision+1 WHERE singleton=true',[JSON.stringify(original)]);}
  expect((await app.inject('/health/ready')).statusCode).toBe(200);
 });
 it('applies the database upload limit through existing App routes',async()=>{
  await save('storage',{'storage.maxUploadBytes':1000});
  const cfg=loadConfig('api-server',{...env,DATABASE_URL:process.env.TEST_DATABASE_API_URL}),api=await buildApiServer({config:cfg});
  const userId=await insertFixtureUser(root),sessionId=randomUUID(),bearer=await insertFixtureSession(root,userId,sessionId);
  try{
   const r=await api.inject({method:'POST',url:'/api/v1/media/upload-token',headers:{...fixtureScopeHeaders(bearer),'x-idempotency-key':randomUUID()},payload:{fileName:'large.txt',mimeType:'text/plain',sizeBytes:1001}});
   expect(r.statusCode,r.body).toBe(400);expect(r.json().error.code).toBe('UPLOAD_METADATA_INVALID');
  }finally{await api.close();await save('storage',{'storage.maxUploadBytes':104857600});}
 });
 it('validates RAG parameters and isolates current query/attempt snapshots from subsequent edits',async()=>{
  for(const patch of [{'rag.searchConcurrency':51},{'rag.embeddingBatchSize':0},{'rag.embeddingApiKey':'must-not-persist'}])expect((await save('rag',patch)).statusCode).toBe(400);
  expect((await save('rag',{'rag.rrfK':44},undefined,{cookie:operatorCookie,origin:env.ADMIN_PUBLIC_BASE_URL,'x-csrf-token':operatorCsrf})).statusCode).toBe(403);
  expect((await save('rag',{'rag.rrfK':44,'rag.embeddingBatchSize':3,'rag.plainTextMaxChars':43210})).statusCode).toBe(200);
  const settings=new RuntimeSettings(workerPool,workerConfig);
  let release!:()=>void,entered!:()=>void;const gate=new Promise<void>(r=>release=r),start=new Promise<void>(r=>entered=r);
  const first=settings.run(async()=>{expect(workerConfig.milvus.rrfK).toBe(44);expect(workerConfig.rag.embeddingBatchSize).toBe(3);entered();await gate;expect(workerConfig.milvus.rrfK).toBe(44);expect(workerConfig.rag.plainTextMaxChars).toBe(43210);});
  await start;
  try{expect((await save('rag',{'rag.rrfK':75,'rag.embeddingBatchSize':6,'rag.plainTextMaxChars':50000})).statusCode).toBe(200);await settings.run(async()=>{expect(workerConfig.milvus.rrfK).toBe(75);expect(workerConfig.rag.embeddingBatchSize).toBe(6);});}
  finally{release();await first;await save('rag',{'rag.rrfK':60,'rag.embeddingBatchSize':32});}
  expect(workerConfig.milvus.rrfK).toBe(60);
 });
 it('admits canonical registered nodes and rejects the retired toggle in API and storage',async()=>{
  await root.query('DELETE FROM processing_nodes');const node=baseNode();await publishTestNode(node);
  await expect(root.query(`UPDATE processing_nodes SET config=jsonb_set(config,'{enabled}','false') WHERE id=$1`,[node.id])).rejects.toMatchObject({code:'23514'});
  const id=randomUUID();expect((await nodes.bind(id,'document')).id).toBe(node.id);await nodes.settle(id);
  expect((await nodes.list())[0]).not.toHaveProperty('enabled');
  const response=await app.inject({method:'PUT',url:'/admin/api/v1/processing-nodes/'+node.id,headers:headers(),payload:{node:{...node,enabled:false},revision:1}});
  expect(response.statusCode).toBe(400);await root.query('DELETE FROM processing_nodes');
 });
 it('assigns by occupied capacity, preserves node affinity and shares document/audio occupancy',async()=>{
  const a=baseNode(),b=baseNode({documentApi:{...defaultDocumentApi(),mode:'async',timeoutSeconds:4000}});await publishTestNode(a);await publishTestNode(b);
  const first=await nodes.bind('first-'+a.id,'document'),second=await nodes.bind('second-'+a.id,'audio');expect(first.id).not.toBe(second.id);
  expect(first.documentApi).toMatchObject({mode:'async',parameters:null,timeoutSeconds:3120});
  expect(second.documentApi).toMatchObject({mode:'async',parameters:null,timeoutSeconds:4000});
  expect((await nodes.bind('first-'+a.id,'document')).id).toBe(first.id);
  await expect(nodes.bind('first-'+a.id,'audio')).rejects.toMatchObject({code:'PROCESSING_ASSIGNMENT_CONFLICT'});
  const disabled={...Object.fromEntries(Object.entries(first).reverse()),name:'Renamed node'} as ProcessingNode;expect((await nodeSave(disabled,1)).statusCode).toBe(200);
  expect((await nodes.assigned('first-'+a.id)).id).toBe(first.id);
  expect((await nodes.bind('third-'+a.id,'document')).id).toBe(first.id);
  const change={...disabled,baseUrl:'http://127.0.0.1:19000',revision:2};expect((await nodeSave(change,2)).statusCode).toBe(409);
  await nodes.settle('first-'+a.id);await nodes.settle('second-'+a.id);await nodes.settle('third-'+a.id);
  await root.query('DELETE FROM processing_nodes');
 });
 it('selects an immutable billing policy without granting the current month twice',async()=>{
  const version='runtime-'+randomUUID().slice(0,8),userId=await insertFixtureUser(root);
  await root.query("INSERT INTO billing_policies(policy_version,mode,monthly_credit_limit,currency) VALUES($1,'development',20000000,'USD')",[version]);
  const cfg=loadConfig('api-server',{...env,DATABASE_URL:process.env.TEST_DATABASE_API_URL,BILLING_MODE:'development'}),pool=poolFor(cfg),settings=new RuntimeSettings(pool,cfg),billing=new BillingService(pool,cfg);
  try{
   await settings.run(()=>transaction(pool,tx=>billing.ensureAccountTx(tx,userId)));
   expect((await save('billing',{'billing.policyVersion':version})).statusCode).toBe(200);
   await settings.run(()=>transaction(pool,tx=>billing.ensureAccountTx(tx,userId)));
   const lots=(await root.query("SELECT policy_version,granted_credits::text FROM credit_lots WHERE user_id=$1 AND lot_kind='monthly'",[userId])).rows;
   expect(lots).toEqual([{policy_version:'credit-policy-v1',granted_credits:'10000000'}]);
  }finally{await save('billing',{'billing.policyVersion':'credit-policy-v1'});await pool.end();}
 });
 it('refuses Admin node creation while retaining existing-node revision protection',async()=>{
  const existing=baseNode();await publishTestNode(existing);
  const count=Number((await root.query('SELECT count(*) AS n FROM processing_nodes')).rows[0].n);
  const created=await nodeSave({...existing,id:randomUUID(),revision:1});expect(created.statusCode).toBe(404);expect(created.json().error.code).toBe('PROCESSING_NODE_NOT_FOUND');
  expect(Number((await root.query('SELECT count(*) AS n FROM processing_nodes')).rows[0].n)).toBe(count);
  expect((await nodeSave({...existing,name:'stale'},0)).statusCode).toBe(409);
 });
 it('stores one JSON configuration per node and increments the existing row on edits',async()=>{
  const node=baseNode();await publishTestNode(node);
  const first=await nodeSave({...node,name:'Renamed CPU'},1);expect(first.statusCode,first.body).toBe(200);
  const next=await nodeSave({...first.json().data,name:'Shared document/audio CPU'},2);expect(next.statusCode,next.body).toBe(200);
  const rows=(await root.query('SELECT * FROM processing_nodes WHERE id=$1',[node.id])).rows;
  expect(rows).toHaveLength(1);expect(Object.keys(rows[0]).sort()).toEqual(['config','created_at','id','revision','updated_at']);
  expect(rows[0].revision).toBe(3);expect(rows[0].config).toMatchObject({name:'Shared document/audio CPU',capabilities:['document','audio']});
  expect(rows[0].config).not.toHaveProperty('enabled');expect(rows[0].config).not.toHaveProperty('revision');expect(rows[0].config).not.toHaveProperty('id');
  expect((await nodes.list()).find(n=>n.id===node.id)).toMatchObject({...node,name:'Shared document/audio CPU',revision:3});
  expect((await nodeSave({...node,name:'Stale edit'},1)).statusCode).toBe(409);
  await expect(root.query(`UPDATE processing_nodes SET config=jsonb_set(config,'{concurrency}','0') WHERE id=$1`,[node.id])).rejects.toMatchObject({code:'23514'});
 });
 it('retains ambiguous execution and resumes its original registered node',async()=>{
  const node=baseNode();await publishTestNode(node);const input={...request(),nodeId:node.id};
  await expect(nodes.withNode('document',input,async()=>{throw new ParserExecutionError('TEST_REMOTE_UNKNOWN');})).rejects.toMatchObject({code:'DOCUMENT_PARSER_EXECUTION_UNKNOWN'});
  expect((await root.query('SELECT settled FROM processing_node_assignments WHERE request_id=$1',[input.requestId])).rows[0].settled).toBe(false);
  const status=await(await nodes.runtime(node)).machine.state.status();expect(status?.uncertain).toBe(1);
  expect((await nodeSave({...node},1)).statusCode).toBe(200);
  expect(await nodes.withNode('document',{...input,resume:true},async ctx=>ctx.baseUrl)).toBe(node.baseUrl);
  expect((await root.query('SELECT settled FROM processing_node_assignments WHERE request_id=$1',[input.requestId])).rows[0].settled).toBe(true);
  await expect(nodes.withNode('document',input,async()=>{throw Error('must not run');})).rejects.toMatchObject({code:'PROCESSING_ASSIGNMENT_SETTLED'});
 });
 it('enforces shared Redis slots across capabilities and protects routing changes until drained',async()=>{
  const node=baseNode();await publishTestNode(node);const first={...request(),nodeId:node.id},second={...request(),nodeId:node.id};
  let release!:()=>void;let started!:()=>void;const gate=new Promise<void>(r=>release=r),start=new Promise<void>(r=>started=r);let audioStarted=false;
  const work=nodes.withNode('document',first,async()=>{started();await gate;});await start;
  const audio=nodes.withNode('audio',second,async()=>{audioStarted=true;});
  try{await new Promise(r=>setTimeout(r,80));expect(audioStarted).toBe(false);expect((await(await nodes.runtime(node)).machine.state.status())?.queued).toBe(1);expect((await nodeSave({...node,concurrency:2},1)).statusCode).toBe(409);}finally{release();await work;await audio;}
  const updated=await nodeSave({...node,concurrency:2},1);expect(updated.statusCode,updated.body).toBe(200);
 });
 it('keeps zero physical foreign keys and indexed ordinary node relationships',async()=>{
  expect((await root.query("SELECT count(*)::int AS n FROM pg_constraint WHERE contype='f' AND connamespace='public'::regnamespace")).rows[0].n).toBe(0);
  const indexes=(await root.query("SELECT indexname FROM pg_indexes WHERE tablename='processing_node_assignments'")).rows.map(r=>r.indexname);expect(indexes).toContain('processing_node_assignments_active');
  await expect(workerPool.query('UPDATE runtime_configuration SET revision=revision+1')).rejects.toMatchObject({code:'42501'});
 });
 it('blocks fresh admission if Redis loses durable remote occupancy',async()=>{
  await root.query('DELETE FROM processing_nodes');const node=baseNode();await publishTestNode(node);const previous=request();
  await expect(nodes.withNode('document',previous,async()=>{throw new ParserExecutionError('TEST_REMOTE_UNKNOWN');})).rejects.toMatchObject({code:'DOCUMENT_PARSER_EXECUTION_UNKNOWN'});
  const runtime=await nodes.runtime(node),keys=await redis.keys(runtime.machine.state.keyPrefix+':*');if(keys.length)await redis.del(...keys);
  let executed=false;await expect(nodes.withNode('audio',request(),async()=>{executed=true;})).rejects.toMatchObject({code:'PROCESSING_NODE_COORDINATION_UNCERTAIN'});expect(executed).toBe(false);
  expect((await root.query('SELECT started,settled FROM processing_node_assignments WHERE request_id=$1',[previous.requestId])).rows[0]).toMatchObject({started:true,settled:false});
 });
});


describe('manual startup: durable tasks, event notifications and mock cloud only',()=>{
 it('completes instance-only startup without a private API dependency and reports unreachable service health separately',async()=>{
  const node=baseNode({name:'Manual CPU node',mode:'ecs',capabilities:['document'],regionId:'cn-beijing',instanceId:'i-manual'+randomUUID().replaceAll('-','').slice(0,16),privateIp:'172.18.102.103',baseUrl:'http://172.18.102.103:8000',healthPath:'/health'});
  node.tokenEnv='PROCESSING_NODE_TOKEN_DOCUMENT';await publishTestNode(node);
  const externalAdmin={...adminConfig,processingNodes:{...adminConfig.processingNodes,cloudControlEnabled:true}};
  const externalWorker={...workerConfig,processingNodes:{...workerConfig.processingNodes,cloudControlEnabled:true}};
  const live=await buildAdminServer({config:externalAdmin,dependencies:{pool:adminPool,check:async()=>({postgres:true,schema:true,redisCache:true,redisQueue:true}),close:async()=>undefined}});
  const path=`/admin/api/v1/processing-nodes/${node.id}/start`;
  expect((await live.inject({method:'POST',url:path})).statusCode).toBe(401);
  expect((await live.inject({method:'POST',url:path,headers:{cookie:superCookie,origin:env.ADMIN_PUBLIC_BASE_URL}})).statusCode).toBe(403);
  expect((await live.inject({method:'POST',url:path,headers:{cookie:operatorCookie,origin:env.ADMIN_PUBLIC_BASE_URL,'x-csrf-token':operatorCsrf}})).statusCode).toBe(403);
  const first=await live.inject({method:'POST',url:path,headers:headers()}),second=await live.inject({method:'POST',url:path,headers:headers()});
  expect(first.statusCode,first.body).toBe(202);expect(second.json().data.taskId).toBe(first.json().data.taskId);
  const taskId=first.json().data.taskId as string;
  const instance:EcsInstance={instanceId:node.instanceId!,regionId:node.regionId!,instanceType:'ecs.c8y.16xlarge',status:'Stopped',stoppedMode:'StopCharging',chargeType:'PostPaid',networkType:'vpc',vpcId:'vpc-test',privateIps:[node.privateIp!],localStorageAmount:0,localStorageCapacity:0,operationLocked:false};
  const cloud:EcsPowerPort={describe:vi.fn(async()=>({...instance})),start:vi.fn(async()=>{instance.status='Starting';}),stopEconomically:vi.fn(async()=>undefined)};
  const workerHealth=vi.fn(async()=>false);
  const monitorErrors:unknown[]=[];
  const controlled=new ProcessingNodes(workerPool,externalWorker,cfg=>{
   const state=new ParserMachineRedis(redis,cfg,env.REDIS_KEY_PREFIX),machine=new DocumentParserMachine(state,cloud,cfg,workerHealth);
   let monitor:ParserMachineIdleMonitor|undefined;
   return {machine,connect:async()=>undefined,watch:async()=>()=>undefined,close:async()=>{await monitor?.close();},startIdleMonitor:async(events:MonitorEvents={})=>{
    if(cfg.mode!=='ecs'||monitor)return;
    const subscriber=redis.duplicate({lazyConnect:true});subscriber.on('error',()=>undefined);
    monitor=new ParserMachineIdleMonitor(machine,subscriber,state.eventsChannel,cfg.idleMs,events);await monitor.start();
   }};
  });
  const jobs=new ProcessingNodeJobs(workerPool,externalWorker,controlled),engine=createTestTaskEngine(workerPool, 15000, { node: jobs });
  const streamAbort=new AbortController();
  const describe=vi.spyOn(AliyunEcsPower.prototype,'describe').mockImplementation(async()=>({...instance})),originalFetch=globalThis.fetch;
  const privateRequest=vi.fn();const health=vi.spyOn(globalThis,'fetch').mockImplementation(async(url,options)=>{if(String(url).startsWith(node.baseUrl)){privateRequest();throw Error('PRIVATE_API_NOT_ALLOWED_OUTSIDE');}return originalFetch(url,options);});
  try{
   await live.listen({host:'127.0.0.1',port:0});const address=live.server.address();if(!address||typeof address==='string')throw Error('TEST_ADDRESS');
   const stream=await fetch(`http://127.0.0.1:${address.port}/admin/api/v1/processing-nodes/${node.id}/events`,{headers:{cookie:superCookie},signal:AbortSignal.any([streamAbort.signal,AbortSignal.timeout(6000)])});
   expect(stream.status).toBe(200);expect(stream.headers.get('content-type')).toContain('text/event-stream');
   const reader=stream.body!.getReader(),decoder=new TextDecoder();let body='';
   const until=async(state:string)=>{while(!body.includes(`"state":"${state}"`)){const chunk=await reader.read();expect(chunk.done).toBe(false);body+=decoder.decode(chunk.value,{stream:true});}};
   await until('starting');
   const run=async()=>{await root.query("UPDATE tasks SET available_at=clock_timestamp()-interval '1 second' WHERE id=$1",[taskId]);const attempt=await engine.claim(taskId,randomUUID());expect(attempt).not.toBeNull();return engine.execute(attempt!);};
   expect(await run()).toBe(false);expect(cloud.start).toHaveBeenCalledTimes(1);
   expect((await root.query('SELECT state,lease_owner,external_state FROM tasks WHERE id=$1',[taskId])).rows[0]).toMatchObject({state:'waiting_external',lease_owner:null,external_state:'none'});
   expect(await run()).toBe(false);expect(cloud.start).toHaveBeenCalledTimes(1);
   instance.status='Running';expect(await run()).toBe(true);
   await until('online');expect(body).toContain('"serviceStatus":"unreachable"');expect(workerHealth).not.toHaveBeenCalled();expect(privateRequest).toHaveBeenCalled();
   expect((await root.query('SELECT state,attempt_no,resume_count FROM tasks WHERE id=$1',[taskId])).rows[0]).toMatchObject({state:'succeeded',attempt_no:3,resume_count:2});
   expect((await root.query('SELECT settled FROM processing_node_assignments WHERE request_id=$1',['manual:'+taskId])).rows[0].settled).toBe(true);
   expect((await root.query("SELECT config->'enabled' AS enabled FROM processing_nodes WHERE id=$1",[node.id])).rows[0].enabled).toBe(null);
   expect(cloud.start).toHaveBeenCalledTimes(1);expect(cloud.stopEconomically).not.toHaveBeenCalled();
   // Manual boots are monitored independently of private API reachability.
   await controlled.startMonitors(error=>monitorErrors.push(error));
   const runtime=await controlled.runtime(node,false),started=await runtime.machine.state.status();
   expect(started).toMatchObject({phase:'ready',active:0,queued:0,uncertain:0});
   expect(await runtime.machine.tick()).toBe('busy');expect(cloud.stopEconomically).not.toHaveBeenCalled();
   await controlled.observe(node.id);
   expect((await runtime.machine.state.status())?.lastActivityMs).toBe(started?.lastActivityMs);
   const [seconds,micros]=await redis.time();
   await redis.hset(`${runtime.machine.state.keyPrefix}:state`,'lastActivity',Number(seconds)*1000+Math.floor(Number(micros)/1000)-node.idleSeconds*1000-1);
   await redis.publish(runtime.machine.state.eventsChannel,'changed');
   await vi.waitFor(()=>expect(cloud.stopEconomically).toHaveBeenCalledTimes(1),{interval:5});
   expect((await runtime.machine.state.status())?.phase).toBe('stopping');
   instance.status='Stopped';expect(await runtime.machine.tick()).toBe('stop_confirmed');
   expect((await runtime.machine.state.status())?.economicallyStopped).toBe(true);
   await until('offline');expect(body).toContain('"canStart":true');await reader.cancel();
   expect(monitorErrors).toEqual([]);expect(workerHealth).toHaveBeenCalled();expect(privateRequest).toHaveBeenCalled();
  }finally{streamAbort.abort();await live.close();await jobs.close();describe.mockRestore();health.mockRestore();}
 });
 it('keeps cloud power control authoritative and does not queue a paid action when explicitly denied',async()=>{
  const scope=await new AdminService(adminPool,adminConfig.adminSessionSecret!).authenticate(superCookie.split('=')[1]);
  const disabled=new ProcessingNodeJobs(adminPool,{...adminConfig,processingNodes:{...adminConfig.processingNodes,cloudControlEnabled:false}});
  const before=Number((await root.query("SELECT count(*) AS n FROM tasks WHERE kind='processing.node-start'")).rows[0].n);
  try{await expect(disabled.start(randomUUID(),scope,randomUUID())).rejects.toMatchObject({code:'PROCESSING_NODE_CLOUD_CONTROL_DISABLED'});expect(Number((await root.query("SELECT count(*) AS n FROM tasks WHERE kind='processing.node-start'")).rows[0].n)).toBe(before);}finally{await disabled.close();}
 });
});

describe('Document parsing uses the durable API callback',()=>{
 it('retires the Admin-only document trial routes',async()=>{
  expect((await app.inject({url:'/admin/api/v1/document-trials/capabilities',headers:{cookie:superCookie}})).statusCode).toBe(404);
  expect((await app.inject({method:'POST',url:'/admin/api/v1/document-trials',headers:headers(),payload:{fileUrl:'https://files.test/a.pdf'}})).statusCode).toBe(404);
 });
 it('uses the API service address for durable user-task callbacks while Admin listens independently',async()=>{
  const apiConfig=loadConfig('api-server',{...env,DATABASE_URL:process.env.TEST_DATABASE_API_URL});
  const api=await buildApiServer({config:apiConfig});
  const apiAddress=await api.listen({host:'127.0.0.1',port:0}),adminAddress=await app.listen({host:'127.0.0.1',port:0});
  const callbacks=new DocumentCallbacks(workerPool,{...workerConfig,apiServiceBaseUrl:apiAddress});
  const missing=new DocumentCallbacks(workerPool,{...workerConfig,apiServiceBaseUrl:undefined});
  const context={source_resource_id:randomUUID(),parse_run_id:randomUUID()},input={requestId:randomUUID(),fingerprint:'a'.repeat(64),taskId:randomUUID(),contexts:[context],timeoutMs:30000,maxResponseBytes:67108864};
  const userId=await insertFixtureUser(root);
  await root.query("INSERT INTO tasks(trace_id,id,user_id,kind,queue,state) VALUES(gen_random_uuid()::text,$1,$2,'file-document.parse','extraction','queued')",[input.taskId,userId]);
  try{
   expect(apiAddress).not.toBe(adminAddress);
   const adminResponse=await fetch(adminAddress+'/admin/api/v1/me',{headers:{cookie:superCookie}});expect(adminResponse.status).toBe(200);await adminResponse.text();
   await expect(transaction(workerPool,tx=>missing.prepare(tx,input))).rejects.toMatchObject({code:'API_SERVICE_ADDRESS_REQUIRED'});
   expect((await root.query('SELECT count(*)::int n FROM document_parse_callbacks WHERE request_id=$1',[input.requestId])).rows[0].n).toBe(0);
   const prepared=await transaction(workerPool,tx=>callbacks.prepare(tx,input));
   expect(new URL(prepared.url).origin).toBe(apiAddress);expect(new URL(prepared.url).origin).not.toBe(env.APP_PUBLIC_BASE_URL);
   const body={event:'extraction.completed',event_id:randomUUID(),job_id:randomUUID(),state:'completed',result:sampleExtraction(context)};
   const response=await fetch(prepared.url,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
   expect(response.status).toBe(200);expect((await response.json()).data).toMatchObject({accepted:true,duplicate:false});
   expect((await callbacks.forRequest(input.requestId))?.terminal_state).toBe('completed');
   const forged=new URL(prepared.url);forged.pathname=forged.pathname.replace(/[^/]+$/,'x'.repeat(43));
   const denied=await fetch(forged,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});expect(denied.status).toBe(404);await denied.text();
  }finally{await api.close();await root.query('DELETE FROM document_parse_callbacks WHERE request_id=$1',[input.requestId]);await root.query('DELETE FROM tasks WHERE id=$1',[input.taskId]);}
 });
});
