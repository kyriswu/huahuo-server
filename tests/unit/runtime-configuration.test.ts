import {describe,it,expect,vi} from 'vitest';
import type pg from 'pg';
import {config} from '../helpers.js';
import {gpuState} from '../../src/modules/funasr/gpu-status.js';
import {defaults,settings,validateValues,applyValues,rejectSecrets,
 GRAPH_CONCURRENCY_KEY,VOICEPRINT_CONCURRENCY_KEY,SCHEDULER_INTERVAL_KEY} from '../../src/modules/runtime-settings/registry.js';
import {loadVoiceprintConfig} from '../../src/config/voiceprint.js';
import {extractionConfig} from '../support/extraction-config.js';
import {documentAckNode,nodeConfig,nodeDocumentConfig,nodeFromRow,type ProcessingNode} from '../../src/modules/processing-nodes/model.js';
import {ProcessingNodes} from '../../src/modules/processing-nodes/service.js';
import {loadProcessingNodesConfig} from '../../src/config/processing-nodes.js';
import {snapshotForSource,kbEmbedding,kbTokenizer} from '../../src/modules/kb/profile.js';
import {indexChunks} from '../../src/lib/rag-indexing/index.js';
import {indexKeywordChunks} from '../../src/lib/search-index/keyword-indexing.js';

const node:ProcessingNode={id:'11111111-1111-4111-8111-111111111111',name:'GPU node',capabilities:['document'],resourceClass:'gpu',mode:'ecs',regionId:'cn-beijing',instanceId:'i-unit12345678',privateIp:'172.18.102.103',baseUrl:'http://172.18.102.103:8000',healthPath:'/health',tokenEnv:null,concurrency:1,idleSeconds:60,startupSeconds:600,queueSeconds:3600,revision:1};
describe('typed runtime registry (no database/cloud)',()=>{
 it('keeps external access independent of legacy imports and only accepts supported provider choices',()=>{
  const base=config('worker');
  const legacy={'linkProvider.xiaohongshu':'dataxapi','linkProvider.douyin':'tikhub'};
  expect(applyValues(base,legacy,1).externalLinkProviders).toEqual({xiaohongshu:'justone',douyin:'justone'});
  const changed=applyValues(base,{...legacy,'externalLinkProvider.xiaohongshu':'tikhub'},2);
  expect(changed.linkProviders).toMatchObject({xiaohongshu:'dataxapi',douyin:'tikhub'});
  expect(changed.externalLinkProviders).toEqual({xiaohongshu:'tikhub',douyin:'justone'});
  for (const id of ['xiaohongshu','douyin']) {
   expect(()=>validateValues({['externalLinkProvider.'+id]:'dataxapi'},base)).toThrow('CONFIGURATION_INVALID');
  }
  for (const id of ['bilibili','wechat','wechat_channels']) {
   expect(()=>validateValues({['externalLinkProvider.'+id]:'justone'},base)).toThrow('CONFIGURATION_KEY_UNKNOWN');
  }
 });
 it('inherits deployed concurrency until an explicit bounded Admin override is saved',()=>{
  const voiceprint=loadVoiceprintConfig({VOICEPRINT_BASE_URL:'http://voiceprint.test',VOICEPRINT_API_TOKEN:'fixture-token',
   VOICEPRINT_THRESHOLD:'0.5',VOICEPRINT_MARGIN:'0.1',VOICEPRINT_DISPATCH_CONCURRENCY:'1',
   ZILLIZ_ENDPOINT:'https://milvus.test',ZILLIZ_TOKEN:'fixture-token'})!;
  const base={...config('worker'),assetGraphConcurrency:7,schedulerIntervalMs:700,voiceprint};
  expect(applyValues(base,{},1)).toMatchObject({assetGraphConcurrency:7,schedulerIntervalMs:700,voiceprint:{dispatchConcurrency:1}});
  const overrides={[GRAPH_CONCURRENCY_KEY]:4,[VOICEPRINT_CONCURRENCY_KEY]:2,[SCHEDULER_INTERVAL_KEY]:300};
  expect(applyValues(base,overrides,2)).toMatchObject({assetGraphConcurrency:4,schedulerIntervalMs:300,voiceprint:{dispatchConcurrency:2}});
  expect(applyValues(base,{[GRAPH_CONCURRENCY_KEY]:null,[VOICEPRINT_CONCURRENCY_KEY]:null,[SCHEDULER_INTERVAL_KEY]:null},3))
   .toMatchObject({assetGraphConcurrency:7,schedulerIntervalMs:700,voiceprint:{dispatchConcurrency:1}});
  for(const values of [{[GRAPH_CONCURRENCY_KEY]:501},{[VOICEPRINT_CONCURRENCY_KEY]:0},{[SCHEDULER_INTERVAL_KEY]:99},
   {[SCHEDULER_INTERVAL_KEY]:'300'},{'tasks.concurrency.indexing':null}])expect(()=>validateValues(values,base)).toThrow('CONFIGURATION_INVALID');
 });
 it('uses a stable ACK document endpoint identity, checks /ready, and rejects external origins',()=>{
  const env={APP_ENV:'test',PROCESSING_NODE_DOCUMENT_ACK_ENABLED:'true',PROCESSING_NODE_DOCUMENT_ACK_REGION_ID:'cn-beijing',
   PROCESSING_NODE_DOCUMENT_ACK_CLUSTER_ID:'c0123456789',PROCESSING_NODE_DOCUMENT_ACK_POOL_ID:'np0123456789',
   PROCESSING_NODE_DOCUMENT_ACK_ENDPOINTS:'http://docling-cpu.ns-applications.svc.cluster.local:8000,http://docling-cpu-elastic.ns-applications.svc.cluster.local:8000'};
  const bootstrap=loadProcessingNodesConfig(env);
  expect(loadProcessingNodesConfig({}).documentAck).toBeUndefined();
  expect(()=>loadProcessingNodesConfig({...env,APP_ENV:'production'})).toThrow('INVALID_CONFIG:APP_ENV');
  const ack=bootstrap.documentAck!;
  const snapshot=documentAckNode(ack);
  expect(snapshot.id).toBe(loadProcessingNodesConfig(env).documentAck?.endpoints[0].nodeId);
  expect(snapshot).toMatchObject({resourceClass:'cpu',capabilities:['document'],healthPath:'/ready'});
  expect(nodeConfig(snapshot,bootstrap)).toMatchObject({baseUrl:ack.endpoints[0].baseUrl,healthPath:'/ready',concurrency:2});
  expect(()=>loadProcessingNodesConfig({...env,PROCESSING_NODE_DOCUMENT_ACK_ENDPOINTS:'https://parser.example.com'})).toThrow('INVALID_CONFIG:PROCESSING_NODE_DOCUMENT_ACK_ENDPOINTS');
 });
 it('keeps seeded nodes unavailable when local processing is disabled',async()=>{
  const bootstrap=loadProcessingNodesConfig({PROCESSING_NODES_ENABLED:'false',PROCESSING_NODES_CLOUD_CONTROL_ENABLED:'true'});
  expect(bootstrap).toMatchObject({enabled:false,cloudControlEnabled:false});
  const query=vi.fn();
  const nodes=new ProcessingNodes({query} as unknown as pg.Pool,{...config(),processingNodes:bootstrap});
  await expect(nodes.list()).resolves.toEqual([]);
  await expect(nodes.observe(node.id)).rejects.toMatchObject({code:'PROCESSING_NODE_NOT_FOUND'});
  await expect(nodes.bind('local-document','document')).rejects.toMatchObject({code:'PROCESSING_NODE_UNAVAILABLE'});
  await expect(nodes.runtime(node)).rejects.toMatchObject({code:'PROCESSING_NODE_UNAVAILABLE'});
  expect(query).not.toHaveBeenCalled();
 });
 it('reads the canonical node configuration without mutating its fields',()=>{
  const {id,revision,...config}=node;const before=structuredClone(config);
  expect(nodeFromRow({id,revision,config})).toMatchObject(node);expect(config).toEqual(before);
 });
 it('uses service defaults for deployed ECS and keeps overrides local to each node',()=>{
  const cpu={...node,resourceClass:'cpu' as const},defaults=nodeDocumentConfig(cpu);
  expect(defaults).toMatchObject({parameters:null,mode:'async',timeoutMs:3120000});
  const extraction=extractionConfig('async');
  const gpu={...node,documentApi:{mode:'async' as const,parameters:extraction.parameters,timeoutSeconds:3200,pollMs:100,maxResponseBytes:67108864}};
  expect(nodeDocumentConfig(gpu)).toMatchObject({parameters:extraction.parameters,mode:'async',pollMs:100,timeoutMs:3200000});
  expect(nodeDocumentConfig(cpu)).toEqual(defaults);
  expect(()=>nodeConfig({...gpu,documentApi:{...gpu.documentApi,parameters:{output_format:'markdown'}}},loadProcessingNodesConfig({}))).toThrow('PROCESSING_NODE_INVALID');
  expect(()=>nodeDocumentConfig({...gpu,documentApi:{...gpu.documentApi,parameters:{api_key:'must-not-persist'}}})).toThrow('CONFIGURATION_SECRET_FORBIDDEN');
  expect(()=>validateValues({'document.mode':'async'},config())).toThrow('CONFIGURATION_KEY_UNKNOWN');
 });
 it('rejects secret field variants, signed URLs, unknown keys and inconsistent bounds',()=>{
  for(const value of [{ocr:{ALIYUN_RAM_ACCESS_KEY_SECRET:'no'}},{ocr:{apiKey:'no'}},{url:'https://a:b@host.test/'},{url:'https://host.test/a?Signature=no'}])expect(()=>rejectSecrets(value)).toThrow('CONFIGURATION_SECRET_FORBIDDEN');
  for(const values of [{'tasks.retryBaseMs':5000,'tasks.retryMaxMs':1000},{'storage.maxUploadBytes':2147483649},{'unknown':true},{'tasks.maxAttempts':1.5}])expect(()=>validateValues(values,config())).toThrow('CONFIGURATION_');
  expect(()=>validateValues({'storage.maxUploadBytes':2000},{...config(),uploadHardMaxBytes:1000})).toThrow('CONFIGURATION_INVALID');
 });
 it('separates ACS standby, provisioning, CUDA-ready assignments, idle retention and release',()=>{
  const empty={active:0,queued:0,releasing:0,allocated:false};
  expect(gpuState(empty)).toBe('standby');
  expect(gpuState({...empty,allocated:true,queued:1})).toBe('provisioning');
  expect(gpuState({...empty,allocated:true,active:1,queued:1,releasing:1})).toBe('working');
  expect(gpuState({...empty,allocated:true})).toBe('idle');
  expect(gpuState({...empty,releasing:1})).toBe('releasing');
 });
 it('allows only GPU-first or the existing ACK CPU pool for new ASR tasks',()=>{
  expect(applyValues(config(),{},1).asrComputePolicy).toBe('gpu-first');
  expect(applyValues(config(),{'asr.computePolicy':'ack-cpu'},2).asrComputePolicy).toBe('ack-cpu');
  for(const value of ['acs-cpu','gpu-only',true,null,{}]) {
   expect(()=>validateValues({'asr.computePolicy':value},config())).toThrow('CONFIGURATION_INVALID');
  }
 });
 it('ignores the retired tag provider in persisted snapshots and omits it from Admin definitions',()=>{
  const key='features.tagProvider',base=config('worker');
  expect(settings.some(definition=>definition.key===key)).toBe(false);
  for(const provider of ['disabled','llm','dify','deterministic']){
   const legacy={[key]:provider,'tasks.maxAttempts':5};
   expect(validateValues(legacy,base)).not.toHaveProperty(key);
   expect(applyValues(base,legacy,2)).toMatchObject({taskPolicy:{maxAttempts:5}});
  }
 });
 it('creates independent default JSON snapshots',()=>{const a=defaults(),b=defaults();a['tasks.maxAttempts']=9;expect(b['tasks.maxAttempts']).toBe(3);});
 it('accepts a single multiline image prompt and rejects empty, oversized or invalid text',()=>{
  const prompt='请提取图片中的信息。\n保留表格结构。';
  expect(applyValues(config(),{'imageInterpretation.prompt':prompt},1).imageInterpretationPrompt).toBe(prompt);
  for(const value of ['', '  ', 'a'.repeat(10001), 'bad\u0000text', '\ud800', 42]){
   expect(()=>validateValues({'imageInterpretation.prompt':value},config())).toThrow('CONFIGURATION_INVALID');
  }
 });
 it('uses one strict registry for stored values and Admin input',()=>{
  const base=config(),stored={'tasks.maxAttempts':5};
  const before=structuredClone(stored),values=validateValues(stored,base);
  expect(values['tasks.maxAttempts']).toBe(5);expect(values['tasks.retryBaseMs']).toBe(1000);
  expect(applyValues(base,values,17).taskPolicy.maxAttempts).toBe(5);expect(stored).toEqual(before);
  for(const key of ['tasks.futureOptional','$schemaVersion','tasks.downloadTimeoutMs','storage.maxSourceBytes']){
   expect(()=>validateValues({[key]:1},base)).toThrow('CONFIGURATION_KEY_UNKNOWN');
  }
  expect(validateValues({},base)).toEqual(defaults());
 });
 it('keeps the embedding timeout bound to its build snapshot after a configuration change',async()=>{
  const base=config();Object.assign(base.rag,{providerMode:'live',embeddingBaseUrl:'https://embedding.test/v1',embeddingApiKey:'synthetic-fixture-key'});
  const snapshot=snapshotForSource(applyValues(base,{'rag.embeddingTimeoutMs':2000},1),'content_asset','markdown');
  const later=applyValues(base,{'rag.embeddingTimeoutMs':9000},2);let signal:AbortSignal|undefined;
  vi.useFakeTimers();const fetchDouble=vi.spyOn(globalThis,'fetch').mockImplementation(async(_url,options)=>new Promise((_resolve,reject)=>{signal=options!.signal as AbortSignal;signal.addEventListener('abort',()=>reject(new DOMException('Fixture timeout','AbortError')),{once:true});}));
  try{
   const request=expect(kbEmbedding(later,snapshot).embed(['fixture'])).rejects.toMatchObject({code:'EMBEDDING_PROVIDER_TIMEOUT'});
   await vi.advanceTimersByTimeAsync(1999);expect(signal?.aborted).toBe(false);
   await vi.advanceTimersByTimeAsync(1);await request;expect(fetchDouble).toHaveBeenCalledTimes(1);
  }finally{fetchDouble.mockRestore();vi.useRealTimers();}
 });
 it.each([300_001,600_000])('accepts the configured %i ms timeout in the asset indexer',async timeout=>{
  const base=config();
  const current=applyValues(base,{'rag.embeddingTimeoutMs':timeout},1);
  const snapshot=snapshotForSource(current,'content_asset','markdown');
  const model=snapshot.embedding!.model;
  const upsert=vi.fn(async()=>{});
  const result=await indexChunks([{id:'fixture',embeddingText:'fixture evidence',metadata:{}}],{
   options:snapshot.indexing,tokenizer:await kbTokenizer(snapshot),
   embeddingAdapter:{model,dimensions:2,embed:async()=>[[1,0]]},
   vectorStoreAdapter:{target:snapshot.target,upsert,delete:async()=>{}},
  });
  expect(result.successCount).toBe(1);
 });
 it('rejects an indexing timeout over the admin bound before sending a write',async()=>{
  expect(()=>validateValues({'rag.embeddingTimeoutMs':600_001},config())).toThrow('CONFIGURATION_INVALID');
  const upsert=vi.fn(async()=>{});
  await expect(indexKeywordChunks([{id:'fixture',sourceId:'source',sourceType:'text',userId:'user',content:'fixture evidence'}],
   {upsert},{timeoutMs:600_001})).rejects.toThrow('KB_KEYWORD_OPTIONS_INVALID');
  expect(upsert).not.toHaveBeenCalled();
 });
 it('retains explicit A10 ECI fallback without credentials in DB data',()=>{
  const fallback={vpcId:'vpc-unit12345678',securityGroupId:'sg-unit12345678',vSwitchIds:['vsw-unit12345678'],instanceTypes:['ecs.gn7i-c8g1.2xlarge'],image:'huahuo-docker-hub-registry-vpc.cn-beijing.cr.aliyuncs.com/ai_service/xberg:gpu-test',acrInstanceId:'cri-unit12345678',extraStorageGiB:40,bucket:'unit-bucket',keyPrefix:'huahuo'};
  const loaded=nodeConfig({...node,eciFallback:fallback},loadProcessingNodesConfig({}));
  expect(loaded.mode).toBe('ecs');if(loaded.mode==='ecs')expect(loaded.eciFallback?.spec.spot.strategy).toBe('NoSpot');
  expect(JSON.stringify(loaded)).not.toContain('validation-only');
  expect(()=>nodeConfig({...node,resourceClass:'cpu',eciFallback:fallback},loadProcessingNodesConfig({}))).toThrow('PROCESSING_NODE_INVALID');
 });
 it('resolves a named token at the operation boundary and rejects malformed references',()=>{
  const bootstrap=loadProcessingNodesConfig({PROCESSING_NODE_TOKEN_DOCUMENT:'local-test-token'});
  expect(nodeConfig({...node,tokenEnv:'PROCESSING_NODE_TOKEN_DOCUMENT'},bootstrap).apiToken).toBe('local-test-token');
  expect(()=>nodeConfig({...node,tokenEnv:'ALIYUN_RAM_ACCESS_KEY_SECRET'},bootstrap)).toThrow('PROCESSING_NODE_INVALID');
  expect(()=>nodeConfig({...node,tokenEnv:'PROCESSING_NODE_TOKEN_MISSING'},bootstrap)).toThrow('PROCESSING_NODE_TOKEN_UNAVAILABLE');
  expect(nodeConfig({...node,tokenEnv:'PROCESSING_NODE_TOKEN_MISSING'},bootstrap,false).apiToken).toBeUndefined();
 });
});
