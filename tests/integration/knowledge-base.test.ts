import { createTestTaskEngine } from '../support/task-engine.js';
import {DocumentAckNodePoolStore} from '../../src/modules/processing-nodes/document-ack.js';
import {ProcessingNodes} from '../../src/modules/processing-nodes/service.js';
import {beforeAll,afterAll,describe,it,expect,vi} from 'vitest';
import {createHash,randomUUID} from 'node:crypto';
import {Readable} from 'node:stream';
import pg from 'pg';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {loadTestConfig as loadConfig} from '../sms-fixture.js';
import {migrate} from '../../src/db/migrate.js';
import {poolFor} from '../../src/plugins/dependencies.js';
import {ContentAssetService} from '../../src/modules/content-assets/service.js';
import {ContentAssetIndexService} from '../../src/modules/ingestion/service.js';
import {ContentAssetIndexJobs} from '../../src/modules/ingestion/jobs.js';
import {KnowledgeIndexJobs} from '../../src/modules/kb/jobs.js';
import {uuidFor} from '../../src/modules/kb/repository.js';
import {snapshotForSource,kbEmbedding,kbTokenizer} from '../../src/modules/kb/profile.js';
import {splitKnowledgeContent} from '../../src/modules/kb/split.js';
import {mockKnowledgeIndex} from '../support/kb-index.js';
import {mockOssUploadConfig,testOssConfig} from '../support/oss-upload.js';
import type {KbBuild,KbSnapshot} from '../../src/modules/kb/types.js';
import {RagQueryService,ragImageKey,type RagImageRequest} from '../../src/modules/rag/query-service.js';
import {RagImageLinks} from '../../src/modules/rag/image-links.js';
import {StorageService} from '../../src/modules/storage/service.js';
import {RagIngestionRepository} from '../../src/modules/rag/repository.js';
import {RagIngestionJobs} from '../../src/modules/rag/jobs.js';
import {LocalStorageAdapter,storageFor} from '../../src/modules/storage/port.js';
import {transaction} from '../../src/modules/identity/store.js';
import {auditKbPage,type AuditCursor,type ExternalPoint} from '../../src/modules/kb/consistency.js';
import {createMilvusInspection} from '../../src/integrations/search-index/milvus-inspection.js';
import {repairKbSource} from '../../src/modules/kb/consistency-repair.js';
import {kbSourceProgress,kbTaskBacklog} from '../../src/modules/kb/source-status.js';
import {listPublishedBuilds} from '../../src/modules/kb/read.js';
import {SearchQueryTiming} from '../../src/modules/rag/query-timing.js';
import {TextIngestionService} from '../../src/modules/text-ingestion/service.js';
import {TextIngestionJobs} from '../../src/modules/text-ingestion/jobs.js';
import { createTaskScheduler } from '../../src/apps/task-workflows.js';
import {QueuePublisher} from '../../src/modules/tasks/publisher.js';
import {createTaskWorkers} from '../../src/apps/worker.js';
import {createMilvusClient} from '../../src/integrations/search-index/milvus.js';
import {knowledgeIndex,type IndexFactory} from '../../src/modules/kb/profile.js';
import {requireIndexKind} from '../../src/lib/search-index/factory.js';
import type {HybridIndex,KeywordIndex,KeywordPoint,RecallHit,SearchOptions} from '../../src/lib/search-index/types.js';
import {buildApiServer} from '../../src/apps/api-server.js';
import {insertFixtureUser,insertFixtureSession,testJwtEnv} from './jwt-fixture.js';
import { fixtureScopeHeaders } from './jwt-fixture.js';
import {RuntimeSettings} from '../../src/modules/runtime-settings/service.js';
import {configureTestMilvus} from '../support/milvus.js';
import {generateDiffEdits,type DiffPoint} from '../support/kb-diff.js';
import {ManticoreFileDocuments} from '../../src/integrations/search-index/file-documents.js';
import {unseal} from '../../src/lib/crypto.js';
import {refreshLinkAssetIndexPage} from '../../src/entrypoints/refresh-link-asset-index.js';
import {DataType,type ConsistencyLevelEnum} from '@zilliz/milvus2-sdk-node';
import * as markdownInput from '../../src/lib/markdown-images.js';
const url=process.env.TEST_DATABASE_MIGRATION_URL;
if(!url||!/^huahuo_test_/.test(new URL(url).pathname.slice(1)))throw new Error('ISOLATED_TEST_DB_REQUIRED');
const temp=await mkdtemp(join(tmpdir(),'kb-integration-'));
const env={...process.env,APP_ENV:'test',APP_PUBLIC_BASE_URL:'http://kb.test',ADMIN_PUBLIC_BASE_URL:'http://admin.kb.test',LOG_LEVEL:'silent',DATABASE_URL:process.env.TEST_DATABASE_API_URL,APP_TOKEN_SECRET:'kb-test-secret-'.repeat(4),ALLOW_MOCK_PROVIDERS:'true',RAG_PROVIDER_MODE:'mock',RAG_RERANK_PROVIDER:'disabled',STORAGE_DRIVER:'local',STORAGE_LOCAL_ROOT:temp,RAG_SOURCE_ALLOWED_HOSTS:'fixture.test',...testJwtEnv};
const config=loadConfig('api-server',env),workerConfig=loadConfig('worker',{...env,DATABASE_URL:process.env.TEST_DATABASE_WORKER_URL});
// Snapshots, jobs, queries and direct schema checks share the isolated target.
for(const cfg of [config,workerConfig])configureTestMilvus(cfg);
for(const cfg of [config,workerConfig]){cfg.kb.contentAssetEnabled=true;Object.assign(cfg.rag,{embeddingBatchSize:2,embeddingMaxRetries:0});}
const root=poolFor(loadConfig('migrate',{DATABASE_URL:url})),pool=poolFor(config),wp=poolFor(workerConfig);
const memory=mockKnowledgeIndex();
const targets:string[]=[];
const factory:IndexFactory=(snapshot:KbSnapshot)=>{
 targets.push(snapshot.target.collection);
 return process.env.TEST_MILVUS_ADDRESS?knowledgeIndex(config,snapshot,undefined,wp):snapshot.mode==='hybrid'?memory:memory.keyword;
};
const embeddings=vi.fn(async(s:KbSnapshot)=>kbEmbedding(config,s));
const deps={index:factory,embedding:(s:KbSnapshot)=>{const e=kbEmbedding(config,s);return {...e,model:s.embedding!.model,dimensions:1024,embed:vi.fn(async(texts:string[])=>{await embeddings(s);return e.embed(texts);})};}};
const queryEmbedding=kbEmbedding(config,snapshotForSource(config,'content_asset','markdown'));
const queries=new RagQueryService(pool,config,{index:factory,embedding:queryEmbedding});
const assets=new ContentAssetService(pool,config.appTokenSecret!,config,queries);
const imageConfig=mockOssUploadConfig(config),imageAssets=new ContentAssetService(pool,imageConfig.appTokenSecret!,imageConfig,queries);
const indexing=new ContentAssetIndexService(pool,config),jobs=new ContentAssetIndexJobs(wp,workerConfig,deps),engine=createTestTaskEngine(wp, 120000);
async function fixture(withWorkspace=true){const userId=await insertFixtureUser(root),sessionId=randomUUID(),workspaceId=randomUUID();const bearer=await insertFixtureSession(root,userId,sessionId);if(withWorkspace)await root.query("INSERT INTO workspaces(id,user_id,display_name,is_default,bootstrap_receipt_id) VALUES($1,$2,'KB',true,$3)",[workspaceId,userId,randomUUID()]);return {bearer,workspaceId,scope:{userId,sessionId,traceId:randomUUID()}};}
async function latest(id:string){return (await root.query<KbBuild>(`SELECT * FROM kb_content_asset_hybrid_builds WHERE source_id=$1 AND source_revision=(SELECT part_revision_id::text FROM content_asset_parts WHERE content_asset_id=$1 AND part='raw' ORDER BY revision DESC LIMIT 1) ORDER BY created_at DESC LIMIT 1`,[id])).rows[0]!;}
async function claimTask(taskId:string){
 return vi.waitFor(async()=>{
  const attempt=await engine.claim(taskId,randomUUID());
  expect(attempt).toBeTruthy();
  return attempt!;
 },{interval:25,timeout:6000});
}
async function disconnectFixtureSession(client:pg.Client|undefined){
 const database=new URL(url!);
 if(!client||client.host!=='127.0.0.1'||client.port!==Number(database.port)||client.database!==database.pathname.slice(1))
  throw new Error('TEST_LOCK_NOT_ISOLATED');
 const ended=new Promise<void>(resolve=>client.once('end',resolve));
 client.connection.stream.destroy();
 await ended;
}
async function runContentAsset(id:string,indexer=jobs){return runBuild(await latest(id),indexer);}
async function runBuild(b:KbBuild,indexer:ContentAssetIndexJobs){
 const attempt=await claimTask(b.task_id),result=await indexer.execute(attempt);
 expect(await engine.finish(attempt,result.digest,result.bytes)).toBe(true);
 if(indexer===jobs&&process.env.TEST_MILVUS_ADDRESS){
  const {rows}=await root.query<{point_id:string}>('SELECT c.point_id FROM kb_content_asset_hybrid_chunks c JOIN kb_content_asset_hybrid_builds b ON b.id=c.build_id WHERE b.id=$1 AND b.published ORDER BY c.ordinal DESC LIMIT 1',[b.id]);
  if(rows[0]){
   // These tests exercise *published* fixtures. Wait for this setup write before starting a query or a concurrent edit.
   const client=createMilvusClient(config.milvus),pk=b.snapshot.assetMetadata?'chunk_id':'id';
   try{
    await client.connectPromise;
    const reply=await client.query({collection_name:b.snapshot.target.collection,filter:pk+' == '+JSON.stringify(rows[0].point_id),
     output_fields:[pk],limit:1,consistency_level:'Strong' as unknown as ConsistencyLevelEnum});
    expect(reply.data.map(row=>row[pk])).toEqual([rows[0].point_id]);
   }finally{await client.closeConnection();}
  }
 }
 return b;
}
async function runAssetCleanup(userId:string){
 const task=(await root.query<{id:string}>(
  "SELECT id FROM tasks WHERE user_id=$1 AND kind='kb.content-asset-cleanup' AND state='queued' ORDER BY created_at DESC LIMIT 1",[userId])).rows[0]!;
 const attempt=await claimTask(task.id);
 const result=await jobs.executeCleanup(attempt);
 expect(await engine.finish(attempt,result.digest,result.bytes)).toBe(true);
}
async function create(body='PostgreSQL 数据库支持 MVCC 和 B-tree 索引。'){const f=await fixture(false);const contentAsset=await assets.createContentAsset(f.scope,{sourceKind:'home_upload',title:'KB fixture',parts:{raw:body}},randomUUID());return {...f,contentAsset};}
async function saveParsedFile(versionId:string,body:string){
 const bytes=Buffer.from(body),uri=`phase4-${versionId}.md`;
 await storageFor(config).put(uri,Readable.from([bytes]),'text/markdown',bytes.length);
 await root.query(`UPDATE rag_ingestion_versions SET canonical_content_uri=$2,raw_markdown_uri=$2,content_hash=$3,
  status='PARSED',current_stage='PARSED' WHERE id=$1`,[versionId,uri,createHash('sha256').update(bytes).digest('hex')]);
 await root.query("UPDATE tasks SET queue='indexing' WHERE id=(SELECT task_id FROM rag_ingestion_versions WHERE id=$1)",[versionId]);
}
async function finishFile(worker:RagIngestionJobs,jobId:string){
 const attempt=await claimTask(jobId),result=await worker.execute(attempt);
 if(typeof result==='boolean')throw new Error('EXPECTED_TASK_COMPLETION');
 expect(await engine.finish(attempt,result.digest,result.bytes)).toBe(true);
}
async function visibleFiles(userId:string){
 return (await root.query<{id:string}>(`SELECT id FROM rag_ingestion_versions WHERE user_id=$1
  AND active AND status='SUCCEEDED' AND deleted_at IS NULL ORDER BY id`,[userId])).rows.map(row=>row.id);
}
async function switchFileWorkspace(userId:string){
 await root.query('UPDATE workspaces SET is_default=false WHERE user_id=$1 AND is_default',[userId]);
 await root.query(`INSERT INTO workspaces(id,user_id,display_name,is_default,bootstrap_receipt_id) VALUES($1,$2,'Second KB',true,$3)`,
  [randomUUID(),userId,randomUUID()]);
}
async function readAssetPoints(assetId:string,userId:string):Promise<DiffPoint[]>{
 if(!process.env.TEST_MILVUS_ADDRESS)return [...memory.points.values()]
  .filter(point=>point.sourceId===assetId&&point.userId===userId)
  .map(point=>({pointId:point.id,buildId:point.assetMetadata!.buildId}));
 const client=createMilvusClient(config.milvus);
 try{
  await client.connectPromise;
  const points:DiffPoint[]=[];
  const limit=256;
  for(let offset=0;;offset+=limit){
   const result=await client.query({collection_name:config.kb.contentAssetCollection,
    filter:`source_id == ${JSON.stringify(assetId)} and user_id == ${JSON.stringify(userId)}`,
    output_fields:['chunk_id','build_id'],limit,offset,consistency_level:'Strong' as unknown as ConsistencyLevelEnum});
   expect(result.status.error_code).toBe('Success');
   points.push(...result.data.map(row=>({pointId:String(row.chunk_id),buildId:String(row.build_id)})));
   if(result.data.length<limit)return points;
  }
 }finally{await client.closeConnection();}
}
async function assertAssetConsistency(assetId:string,userId:string,content:string,revision:string){
 const published=(await root.query<KbBuild>('SELECT * FROM kb_content_asset_hybrid_builds WHERE source_id=$1 AND user_id=$2 AND published',[assetId,userId])).rows;
 if(!content.trim()){
  expect(published).toEqual([]);
  expect(await readAssetPoints(assetId,userId)).toEqual([]);
  return;
 }
 expect(published).toHaveLength(1);
 const build=published[0]!;
 expect(build).toMatchObject({source_revision:revision,status:'ready'});
 const {chunks}=await splitKnowledgeContent(content,'hybrid',{format:'markdown',rules:build.snapshot.rules,tokenizer:await kbTokenizer(build.snapshot)});
 const rows=(await root.query('SELECT * FROM kb_content_asset_hybrid_chunks WHERE build_id=$1 ORDER BY ordinal',[build.id])).rows;
 expect(rows).toHaveLength(chunks.length);
 expect(build.chunk_count).toBe(chunks.length);
 for(const draft of chunks){
  expect(rows[draft.ordinal]).toMatchObject({ordinal:draft.ordinal,index_status:'ready',content_hash:draft.contentHash,input_hash:draft.inputHash,
   source_start:draft.start,source_end:draft.end,core_start:draft.coreStart,core_end:draft.coreEnd});
  expect(content.slice(draft.start,draft.end)).toBe(draft.content);
 }
 const byId=(a:{pointId:string},b:{pointId:string})=>a.pointId.localeCompare(b.pointId);
 expect((await readAssetPoints(assetId,userId)).sort(byId)).toEqual(rows.map(row=>({pointId:String(row.point_id),buildId:build.id})).sort(byId));
}
beforeAll(async()=>{await migrate(loadConfig('migrate',{DATABASE_URL:url}));await root.query(`UPDATE runtime_configuration SET "values"="values"||'{"features.contentAssetIndexing":true,"rag.embeddingBatchSize":2,"rag.embeddingMaxRetries":0}'::jsonb,revision=revision+1`);});
afterAll(async()=>{await queries.close();await root.query(`UPDATE runtime_configuration SET "values"="values"-'features.contentAssetIndexing'-'rag.embeddingBatchSize'-'rag.embeddingMaxRetries',revision=revision+1`);await Promise.all([pool.end(),wp.end(),root.end()]);await rm(temp,{recursive:true,force:true});});
describe('two-mode knowledge indexing with real dependencies and deterministic model',()=>{
 it('publishes an 800-character asset chunk and retrieves its last keyword',async()=>{
  const suffix=' deliveryneedle';
  const body='甲'.repeat(800-suffix.length)+suffix;
  const {scope,contentAsset}=await create(body);
  const build=await runContentAsset(contentAsset.contentAssetId);
  expect(build.snapshot.rules).toMatchObject({maxChars:800,overlapChars:50});
  const rows=(await root.query('SELECT char_count,source_start,source_end,index_status FROM kb_content_asset_hybrid_chunks WHERE build_id=$1',[build.id])).rows;
  expect(rows).toEqual([{char_count:800,source_start:0,source_end:800,index_status:'ready'}]);
  const result=await queries.query(scope,{query:'deliveryneedle',mode:'keyword',documentKey:contentAsset.contentAssetId});
  expect(result.results[0]).toMatchObject({content:body});
  await expect(root.query('UPDATE kb_content_asset_hybrid_chunks SET char_count=801 WHERE build_id=$1',[build.id]))
   .rejects.toMatchObject({code:'23514',constraint:'kb_content_asset_hybrid_chunks_char_count_check'});
 });

 it('RAG budget: PostgreSQL withholds oversized bodies and query can return a valid partial result',async()=>{
  const {scope}=await fixture(false),index=mockKnowledgeIndex();
  const writer=new ContentAssetIndexJobs(wp,workerConfig,{...deps,index:()=>index});
  const texts=['budgetneedle '+('大'.repeat(65)),'budgetneedle small'];
  const owned:KbBuild[]=[];
  for(const body of texts){
   const asset=await assets.createContentAsset(scope,{sourceKind:'home_upload',title:'budget fixture',parts:{raw:body}},randomUUID());
   owned.push(await runContentAsset(asset.contentAssetId,writer));
  }
  const snapshot=snapshotForSource(config,'content_asset','markdown');
  const bodies=await listPublishedBuilds(pool,scope,{sourceType:'content_asset',input:{},snapshot,ids:owned.map(build=>build.id),bodyByteLimit:40});
  expect(bodies.find(body=>body.id===owned[0]?.id)).toMatchObject({source_body:null,source_bytes:Buffer.byteLength(texts[0]!)});
  expect(bodies.find(body=>body.id===owned[1]?.id)).toMatchObject({source_body:texts[1],source_bytes:Buffer.byteLength(texts[1]!)});
  const service=new RagQueryService(pool,config,{index:()=>index,limits:{originBytes:40}}),timing=new SearchQueryTiming();
  try{
   const hit=await service.query(scope,{mode:'keyword',query:'budgetneedle',topK:2},timing);
   expect(hit.results.map(result=>result.content)).toEqual([texts[1]]);
   expect(timing.snapshot()).toMatchObject({originBytes:Buffer.byteLength(texts[1]!),limits:['origin_bytes']});
   await expect(service.query(scope,{mode:'keyword',query:'budgetneedle',documentKey:owned[0]!.source_id})).rejects.toMatchObject({code:'RAG_SEARCH_UNAVAILABLE'});
  }finally{await service.close();}
 });
 it('RAG budget: stops an oversized object stream and avoids opening the next source',async()=>{
  const {scope}=await fixture(),repo=new RagIngestionRepository(pool,config),index=mockKnowledgeIndex().keyword;
  const writer=new RagIngestionJobs(wp,workerConfig,storageFor(config),{kb:{index:()=>index}});
  const bodies=['budgetdoc first','budgetdoc '+ 'x'.repeat(80),'budgetdoc last'];
  const docs=[];
  for(const [ordinal,body] of bodies.entries()){
   const fileName=`budget${ordinal}.md`,created=await repo.create(scope,{ossUrl:`https://fixture.test/${fileName}`,fileName,mimeType:'text/markdown'});
   await saveParsedFile(created.documentVersionId,body);
   await finishFile(writer,created.jobId);
   docs.push(created);
  }
  const hits=docs.map(({documentVersionId},i)=>({chunkKey:[...index.points.values()].find(point=>point.sourceId===documentVersionId)!.id,
   content:bodies[i]!,score:docs.length-i}));
  const originalRead=LocalStorageAdapter.prototype.read,streams:Readable[]=[];
  const read=vi.spyOn(LocalStorageAdapter.prototype,'read').mockImplementation(async function(this:LocalStorageAdapter,...args:Parameters<typeof originalRead>){
   const stream=await originalRead.apply(this,args);streams.push(stream);return stream;
  });
  const service=new RagQueryService(pool,config,{index:()=>({...index,searchKeyword:async()=>hits}),limits:{originBytes:40}});
  try{
   const timing=new SearchQueryTiming();
   const result=await service.query(scope,{sourceType:'file',query:'budgetdoc',topK:3},timing);
   expect(result.results.map(hit=>hit.content)).toEqual([bodies[0]]);
   expect(read.mock.calls.map(([key])=>key)).toEqual(docs.slice(0,2).map(doc=>`phase4-${doc.documentVersionId}.md`));
   expect(streams.every(stream=>stream.destroyed)).toBe(true);
   expect(timing.snapshot().limits).toContain('origin_bytes');
  }finally{read.mockRestore();await Promise.all([service.close(),writer.close()]);}
 });
 it.skipIf(!process.env.TEST_MILVUS_ADDRESS)('RAG budget: a hot query burst leaves room for another account and concurrent indexing',async()=>{
  const hot=await create('budgethot known evidence'),quiet=await create('budgetquiet known evidence');
  await runContentAsset(hot.contentAsset.contentAssetId);
  await runContentAsset(quiet.contentAsset.contentAssetId);
  let release!:()=>void,started!:()=>void;
  const blocked=new Promise<void>(resolve=>{release=resolve;}),entered=new Promise<void>(resolve=>{started=resolve;});
  const model=kbEmbedding(config,snapshotForSource(config,'content_asset','markdown'));
  let hotEmbeddings=0;
  const service=new RagQueryService(pool,config,{index:factory,limits:{active:4,perUserActive:2,queued:2,perUserQueued:1},
   embedding:{...model,embed:async texts=>{
    hotEmbeddings++;started();await blocked;return model.embed(texts);
   }}});
  const requests=Array.from({length:12},()=>service.query(hot.scope,{query:'budgethot',mode:'hybrid'}).catch((error:unknown)=>error));
  try{
   await entered;
   const began=performance.now();
   const quietQuery=service.query(quiet.scope,{query:'budgetquiet',mode:'keyword'}).then(result=>({result,ms:performance.now()-began}));
   const saved=await assets.updateContentAsset(quiet.scope,quiet.contentAsset.contentAssetId,{parts:{raw:'budgetquiet revised evidence'}},quiet.contentAsset.etag,randomUUID());
   await runContentAsset(saved.contentAssetId);
   const {result,ms}=await quietQuery;
   // The revision can change during recall; a second query must retrieve the current evidence.
   expect(result.results.every(hit=>hit.documentKey===saved.contentAssetId)).toBe(true);
   expect((await service.query(quiet.scope,{query:'budgetquiet',mode:'keyword'})).results[0]?.content).toContain('revised');
   expect(hotEmbeddings).toBe(1);
   release();
   const replies=await Promise.all(requests);
   const rejected=replies.filter(reply=>reply instanceof Error);
   expect(rejected).toHaveLength(9);
   for(const reply of rejected)expect(reply).toMatchObject({code:'RAG_SEARCH_UNAVAILABLE',statusCode:503});
   for(const reply of replies.filter(reply=>!(reply instanceof Error)))expect(reply).toMatchObject({results:[expect.objectContaining({documentKey:hot.contentAsset.contentAssetId})]});
   console.log(JSON.stringify({benchmark:'rag-query-admission-burst',offered:12,rejected:rejected.length,quietQueryMs:Math.round(ms)}));
  }finally{release();await Promise.allSettled(requests);await service.close();}
 },25_000);
 it.skipIf(process.env.TEST_RAG_DIFF!=='true')('RAG diff delivers the latest revision through Redis after losing a job',async()=>{
  const queuePrefix='rag-diff-'+randomUUID();
  const schedulerConfig=loadConfig('scheduler',{...env,DATABASE_URL:process.env.TEST_DATABASE_SCHEDULER_URL,REDIS_KEY_PREFIX:queuePrefix});
  const schedulerPool=poolFor(schedulerConfig);
  const publisher=new QueuePublisher(schedulerConfig);
  const scheduler=createTaskScheduler(schedulerPool,publisher);
  const workerSettings={...workerConfig,queuePrefix,workerQueues:['indexing' as const]};
  let workers:ReturnType<typeof createTaskWorkers>|undefined;
  // The PG/Redis-only mode still consumes real queue jobs, using the suite's in-memory vector adapter.
  const execute=ContentAssetIndexJobs.prototype.execute;
  const memoryWorker=process.env.TEST_MILVUS_ADDRESS?undefined:
   vi.spyOn(ContentAssetIndexJobs.prototype,'execute').mockImplementation(attempt=>execute.call(jobs,attempt));
  try{
   const {scope,contentAsset}=await create('# Anchor\nanchoralpha\n\n# Edit\nobsoletebeta'), id=contentAsset.contentAssetId;
   const oldBuild=await latest(id);
   const body='# Anchor\nanchoralpha\n\n# Edit\nnewgamma';
   const saved=await assets.updateContentAsset(scope,id,{parts:{raw:body}},contentAsset.etag,randomUUID());
   const current=await latest(id);
   const queue=publisher.queues.get('indexing')!;
   await queue.waitUntilReady();
   const delivery=await vi.waitFor(async()=>{
    await scheduler.dispatch();
    const {rows}=await root.query<{id:string}>("SELECT id FROM task_outbox WHERE task_id=$1 AND status='sent'",[current.task_id]);
    expect(rows).toHaveLength(1);
    return rows[0]!;
   },{interval:100,timeout:6000});
   const original=await queue.getJob(delivery.id);
   expect(original?.data).toEqual({taskId:current.task_id});
   await original!.remove();
   expect(await queue.getJob(delivery.id)).toBeUndefined();
   await root.query("UPDATE task_outbox SET sent_at='1900-01-01' WHERE id=$1",[delivery.id]);
   await vi.waitFor(async()=>{
    await scheduler.recover();
    await scheduler.dispatch();
    expect((await queue.getJob(delivery.id))?.data).toEqual({taskId:current.task_id});
    expect((await root.query('SELECT id,status FROM task_outbox WHERE task_id=$1',[current.task_id])).rows)
     .toEqual([{id:delivery.id,status:'sent'}]);
   },{timeout:6000,interval:100});
   workers=createTaskWorkers(wp,workerSettings);
   await vi.waitFor(async()=>{
    const task=(await root.query('SELECT state,attempt_no FROM tasks WHERE id=$1',[current.task_id])).rows[0];
    expect(task).toEqual({state:'succeeded',attempt_no:1});
    expect((await root.query('SELECT state,error_code FROM tasks WHERE id=$1',[oldBuild.task_id])).rows[0])
     .toEqual({state:'failed',error_code:'KB_SOURCE_SUPERSEDED'});
   },{interval:50,timeout:35_000});
   expect((await root.query('SELECT id FROM task_results WHERE task_id=$1',[current.task_id])).rows).toHaveLength(1);
   await assertAssetConsistency(id,scope.userId,body,saved.parts.raw!.partRevisionId);
   const found=(await queries.query(scope,{query:'newgamma',mode:'keyword',documentKey:id})).results;
   expect(found.length).toBeGreaterThan(0);
   expect(found[0]).toMatchObject({partRevisionId:saved.parts.raw!.partRevisionId,content:'# Edit\nnewgamma'});
   const {sourceStart,sourceEnd,content}=found[0]!;
   expect([typeof sourceStart,typeof sourceEnd]).toEqual(['number','number']);
   expect(body.slice(Number(sourceStart),Number(sourceEnd))).toBe(content);
   expect((await queries.query(scope,{query:'obsoletebeta',mode:'keyword',documentKey:id})).results).toEqual([]);
  }finally{
   try{await workers?.close();}
   finally{
    memoryWorker?.mockRestore();
    await Promise.all([publisher.close(),schedulerPool.end()]);
   }
  }
 },60_000);
 it('counts queued parser tasks before first delivery and hands demand to the document assignment atomically', async () => {
  const ackConfig=mockOssUploadConfig(loadConfig('api-server',{...env,
   PROCESSING_NODE_DOCUMENT_ACK_ENABLED:'true',PROCESSING_NODE_DOCUMENT_ACK_REGION_ID:'cn-beijing',
   PROCESSING_NODE_DOCUMENT_ACK_CLUSTER_ID:'c0123456789',PROCESSING_NODE_DOCUMENT_ACK_POOL_ID:'np'+randomUUID().replaceAll('-',''),
   PROCESSING_NODE_DOCUMENT_ACK_ENDPOINTS:'http://docling-cpu.ns-applications.svc:8080,http://docling-cpu-elastic.ns-applications.svc:8080'}));
  ackConfig.rag.sourceAllowedHosts.push('fixture-assets.oss-cn-beijing.aliyuncs.com');
  const ack=ackConfig.processingNodes.documentAck!;
  const nodes=new ProcessingNodes(wp,ackConfig),store=new DocumentAckNodePoolStore(wp,ack);
  const text=new TextIngestionService(pool,ackConfig),rag=new RagIngestionRepository(pool,ackConfig);
  const {scope}=await fixture();
  const resourceId=randomUUID();
  await root.query(`INSERT INTO resources(resource_id,user_id,file_name,mime_type,size_bytes,object_key,object_version,storage_driver,storage_bucket,status)
    VALUES($1,$2,'source.pdf','application/pdf',3145728,$1,'etag:fixture','aliyun-oss',$3,'ready')`,
    [resourceId,scope.userId,testOssConfig.bucket]);
  const file={ossUrl:'https://fixture-assets.oss-cn-beijing.aliyuncs.com/uploads/'+resourceId,fileName:'source.pdf',mimeType:'application/pdf',sourceResourceId:resourceId};
  const created=await rag.create(scope,file);
  await rag.create(scope,file);
  const upload=await text.create(scope,{source_type:'FILE_UPLOAD',origin_resource_uri:'https://fixture.test/source.pdf'},randomUUID());
  await text.create(scope,{source_type:'MANUAL_INPUT',raw_content:'manually typed'},randomUUID());
  expect(await store.counts()).toEqual({queued:1,active:0});
  const {current_task_id:externalId}=(await root.query('SELECT current_task_id FROM text_ingestion_jobs WHERE id=$1',[upload.id])).rows[0];
  // The Worker selects ACK for external sources only when no URI node exists.
  await expect(nodes.bind(externalId+':parse:1','document',{taskId:externalId})).rejects.toMatchObject({phase:'admitting'});
  expect(await store.counts()).toEqual({queued:2,active:0});

  const requestId=created.jobId+':parse:1';
  await expect(nodes.bind(requestId,'document',{taskId:created.jobId,nodeId:randomUUID()})).rejects.toMatchObject({code:'PROCESSING_NODE_NOT_FOUND'});
  expect(await store.counts()).toEqual({queued:2,active:0});
  const startedAt=new Date();
  await store.withLock(async(state,save)=>save({...state,startedAt,readyAt:startedAt,maxConcurrency:ack.concurrency,
   documentReadiness:{endpointIds:[ack.endpoints[1].nodeId],observedAt:startedAt}}));
  expect((await nodes.bind(requestId,'document',{taskId:created.jobId})).id).toBe(ack.endpoints[1].nodeId);
  expect(await store.counts()).toEqual({queued:2,active:0});
  expect((await wp.query('SELECT pending_document_node_id FROM tasks WHERE id=$1',[created.jobId])).rows[0].pending_document_node_id).toBeNull();
  await wp.query('UPDATE processing_node_assignments SET started=true WHERE request_id=$1',[requestId]);
  expect(await store.counts()).toEqual({queued:1,active:1});

  const failFile=()=>root.query("UPDATE tasks SET state='failed' WHERE id=(SELECT current_task_id FROM text_ingestion_jobs WHERE id=$1)",[upload.id]);
  await failFile();
  expect(await store.counts()).toEqual({queued:0,active:1});
  await text.retry(scope,upload.id,randomUUID());
  expect(await store.counts()).toEqual({queued:0,active:1});
  await failFile();
  await root.query("UPDATE text_ingestion_jobs SET raw_content='already parsed' WHERE id=$1",[upload.id]);
  await text.retry(scope,upload.id,randomUUID());
  expect(await store.counts()).toEqual({queued:0,active:1});

  const cancelled=await rag.create(scope,{...file,idempotencyKey:randomUUID()});
  expect(await store.counts()).toEqual({queued:1,active:1});
  await rag.action(scope,cancelled.jobId,'delete');
  expect(await store.counts()).toEqual({queued:0,active:1});
  await nodes.settle(requestId);
  expect(await store.counts()).toEqual({queued:0,active:0});
 });
 it('refreshes cached recall parameters without closing a client still used by an earlier query',async()=>{
  // This cache-lifetime probe wraps the deterministic index; populate that same
  // index even when the rest of the suite uses the real ephemeral Milvus.
  const f=await create('runtimecache fixture body');await runContentAsset(f.contentAsset.contentAssetId,new ContentAssetIndexJobs(wp,workerConfig,{...deps,index:()=>memory}));
  const original=(await root.query('SELECT "values" FROM runtime_configuration')).rows[0].values;
  const settings=new RuntimeSettings(pool,config),seen:{rrfK:number;closed:ReturnType<typeof vi.fn>}[]=[];
  let release!:()=>void,entered!:()=>void;const gate=new Promise<void>(r=>release=r),start=new Promise<void>(r=>entered=r);
  const q=new RagQueryService(pool,config,{index:()=>{
   const closed=vi.fn(async()=>{}),ordinal=seen.length;seen.push({rrfK:config.milvus.rrfK,closed});
   return {...memory,close:closed,searchKeyword:async(query,options)=>{if(ordinal===0){entered();await gate;}return memory.searchKeyword(query,options);}};
  }});
  const patch=async(rrfK:number)=>root.query(`UPDATE runtime_configuration SET "values"="values"||$1::jsonb,revision=revision+1`,[JSON.stringify({'rag.rrfK':rrfK})]);
  let first:Promise<unknown>|undefined;
  try{
   await patch(41);first=settings.run(()=>q.query(f.scope,{query:'runtimecache',mode:'keyword',topK:1,documentKey:f.contentAsset.contentAssetId}));await start;
   await patch(73);expect((await settings.run(()=>q.query(f.scope,{query:'runtimecache',mode:'keyword',topK:1,documentKey:f.contentAsset.contentAssetId}))).results).toHaveLength(1);
   expect(seen.map(s=>s.rrfK)).toEqual([41,73]);expect(seen[0]!.closed).not.toHaveBeenCalled();
   release();await first;expect(seen[0]!.closed).toHaveBeenCalledTimes(1);
   await settings.run(()=>q.query(f.scope,{query:'runtimecache',mode:'keyword',topK:1,documentKey:f.contentAsset.contentAssetId}));expect(seen).toHaveLength(2);
  }finally{release();await first;await q.close();await root.query('UPDATE runtime_configuration SET "values"=$1,revision=revision+1',[JSON.stringify(original)]);}
 });
 it('keeps canonical rerank evidence and hydrates only deduplicated images of final topK on explicit request',async()=>{
  const f=await fixture(),a=randomUUID(),b=randomUUID();
  for(const id of [a,b])await root.query(`INSERT INTO resources(resource_id,user_id,file_name,mime_type,size_bytes,sha256,object_key,object_version,storage_driver,storage_bucket,status)
   VALUES($1,$2,'fixture.png','image/png',1,$3,$1,'fixture','aliyun-oss',$4,'ready')`,[id,f.scope.userId,'a'.repeat(64),imageConfig.storageAliyunOss!.bucket]);
  const first=await imageAssets.createContentAsset(f.scope,{sourceKind:'home_upload',title:'A',parts:{raw:`imageselect ![A](asset://${a})`}},randomUUID());
  const inputBody=`imageselect ![B](asset://${b}) ![repeat](asset://${b})`;
  const second=await imageAssets.createContentAsset(f.scope,{sourceKind:'home_upload',title:'B',parts:{raw:inputBody}},randomUUID());
  const body=second.parts.raw!.contentMarkdown;
  expect(body).toContain('<KBIMAGE');expect(body).not.toContain('![');
  await runContentAsset(first.contentAssetId);await runContentAsset(second.contentAssetId);
  const resolveImages=vi.fn(async(_scope:unknown,images:RagImageRequest[])=>new Map(images.map(image=>[ragImageKey(image),{url:`https://preview.test/${image.resourceId}`,expiresAt:'2099-01-01T00:00:00.000Z'}])));
  const rerank=vi.fn(async(_query:string,candidates:import('../../src/modules/rag/search.js').RagSearchCandidate[])=>{
   expect(candidates.every(c=>!c.content.includes('preview.test')&&!c.content.includes('playbackToken='))).toBe(true);
   return candidates.map(c=>({...c,rerankScore:c.documentKey===second.contentAssetId?10:1}));
  });
  const q=new RagQueryService(pool,config,{index:factory,embedding:{model:'qwen3.7-text-embedding-flash',dimensions:1024,embed:async texts=>kbEmbedding(config,snapshotForSource(config,'content_asset','markdown')).embed(texts)},rerank:{rerank},resolveImages});
  try{
   const ids=await q.query(f.scope,{query:'imageselect',mode:'hybrid',topK:1});
   expect(ids.results[0]).toMatchObject({documentKey:second.contentAssetId,content:body,evidence:{child:body},images:[{resourceId:b},{resourceId:b}]});
   expect(resolveImages).not.toHaveBeenCalled();expect(ids.results[0]).not.toHaveProperty('displayMarkdown');
   const links=await q.query(f.scope,{query:'imageselect',mode:'hybrid',topK:1,assetMode:'links'});
   expect(resolveImages).toHaveBeenCalledTimes(1);expect(resolveImages.mock.calls[0]![1]).toMatchObject([{sourceId:second.contentAssetId,resourceId:b}]);
   expect(resolveImages.mock.calls[0]![1]).toHaveLength(1);
   expect(links.results[0]).toMatchObject({content:body,evidence:{child:body},sourceStart:0,sourceEnd:body.length});
   expect(links.results[0]!.displayMarkdown).toContain(`https://preview.test/${b}`);
   const imageSpans=links.results[0]!.images as Array<{sourceStart:number;sourceEnd:number}>;
   expect(imageSpans).toHaveLength(2);for(const span of imageSpans)expect(body.slice(span.sourceStart,span.sourceEnd)).toContain(`<KBIMAGE uuid="${b}"`);
  }finally{await q.close();}
 });
 it('keeps the in-flight excerpt while the resource service withholds a revoked image',async()=>{
  const f=await fixture(),id=randomUUID();
  await root.query(`INSERT INTO resources(resource_id,user_id,file_name,mime_type,size_bytes,sha256,object_key,object_version,storage_driver,storage_bucket,status)
   VALUES($1,$2,'fixture.png','image/png',1,$3,$1,'fixture','aliyun-oss',$4,'ready')`,[id,f.scope.userId,'a'.repeat(64),imageConfig.storageAliyunOss!.bucket]);
  const contentAsset=await imageAssets.createContentAsset(f.scope,{sourceKind:'home_upload',title:'删除竞态',parts:{raw:`imagedelete ![图](asset://${id})`}},randomUUID());await runContentAsset(contentAsset.contentAssetId);
  const signUrl=vi.fn(async()=> 'https://signed.test/image');
  const port=Object.assign(storageFor(config),{signUrl});
  const resolver=new RagImageLinks(pool,imageConfig,new StorageService(pool,imageConfig,port));
  const q=new RagQueryService(pool,config,{index:factory,embedding:queryEmbedding,resolveImages:resolver.resolve.bind(resolver),
   rerank:{rerank:async(_query,candidates)=>{
    await imageAssets.deleteContentAsset(f.scope,contentAsset.contentAssetId,contentAsset.etag,randomUUID());
    await root.query("UPDATE resources SET status='deleting' WHERE resource_id=$1 AND user_id=$2",[id,f.scope.userId]);
    return candidates.map(c=>({...c,rerankScore:1}));
   }}});
  try{
   const input={query:'imagedelete',mode:'hybrid',assetMode:'links',documentKey:contentAsset.contentAssetId} as const;
   const {results}=await q.query(f.scope,input);
   expect(results[0]?.images).toEqual([expect.objectContaining({resourceId:id})]);
   expect((results[0]!.images as Array<{url?:string}>)[0]?.url).toBeUndefined();
   expect(signUrl).not.toHaveBeenCalled();
   expect((await q.query(f.scope,input)).results).toEqual([]);
  }finally{await q.close();}
 });
 it('associates OCR-only chunks with their whole KBIMAGE without parsing input Markdown at query time',async()=>{
  const f=await fixture(),id=randomUUID();
  await root.query(`INSERT INTO resources(resource_id,user_id,file_name,mime_type,size_bytes,sha256,object_key,object_version,storage_driver,storage_bucket,status)
   VALUES($1,$2,'fixture.png','image/png',1,$3,$1,'fixture','aliyun-oss',$4,'ready')`,[id,f.scope.userId,'a'.repeat(64),imageConfig.storageAliyunOss!.bucket]);
  const tag=`<KBIMAGE uuid="${id}" page="1"><![CDATA[${'crossimage '.repeat(150)}]]></KBIMAGE>`;
  const body=`正文\n\n${tag}\n\n尾部`,start=body.indexOf('<KBIMAGE'),end=start+tag.length;
  const contentAsset=await imageAssets.createContentAsset(f.scope,{sourceKind:'home_upload',title:'OCR范围',parts:{raw:body}},randomUUID());await runContentAsset(contentAsset.contentAssetId);
  const resolveImages=vi.fn(async(_scope:unknown,images:RagImageRequest[])=>new Map(images.map(image=>[ragImageKey(image),{url:`https://preview.test/${image.resourceId}`,expiresAt:'2099-01-01T00:00:00.000Z'}])));
  const q=new RagQueryService(pool,config,{index:factory,resolveImages});
  const parseInput=vi.spyOn(markdownInput,'inputImages').mockImplementation(()=>{throw new Error('QUERY_MUST_NOT_PARSE_INPUT_MARKDOWN');});
  try{
   const result=await q.query(f.scope,{query:'crossimage',mode:'keyword',topK:10,documentKey:contentAsset.contentAssetId,assetMode:'links'});
   expect(result.results.length).toBeGreaterThan(1);
   expect(result.results.some(hit=>Number(hit.sourceStart)>start&&!String(hit.content).includes('<KBIMAGE'))).toBe(true);
   for(const hit of result.results){
    expect(hit.content).toBe(body.slice(Number(hit.sourceStart),Number(hit.sourceEnd)));
    expect(hit.evidence).toEqual({child:hit.content});
    expect(hit.images).toEqual([{resourceId:id,alt:'',sourceStart:start,sourceEnd:end,url:`https://preview.test/${id}`,expiresAt:'2099-01-01T00:00:00.000Z'}]);
    // A partial tag remains evidence; its image is exposed separately, never
    // repaired with invented markup or an offset into the signed view.
    expect(hit.displayMarkdown).toBe(hit.content);
   }
   expect(resolveImages).toHaveBeenCalledTimes(1);expect(resolveImages.mock.calls[0]![1]).toHaveLength(1);
   expect(parseInput).not.toHaveBeenCalled();
  }finally{parseInput.mockRestore();await q.close();}
 });
 it.runIf(Boolean(process.env.TEST_MANTICORE_URL))('Manticore stores file assets once and merges authorized keyword results with Milvus',async()=>{
  const owner=await fixture(false),stranger=await fixture(false),{scope}=owner;
  const fileConfig={...config,manticore:{url:process.env.TEST_MANTICORE_URL!,token:process.env.TEST_MANTICORE_READER!}};
  const embed=vi.fn(queryEmbedding.embed.bind(queryEmbedding));
  const index=vi.fn(factory);
  const reader=new RagQueryService(pool,fileConfig,{index,embedding:{model:queryEmbedding.model,dimensions:1024,embed}});
  const service=new ContentAssetService(pool,fileConfig.appTokenSecret!,fileConfig,reader);
  const store=new ManticoreFileDocuments(fileConfig.manticore);
  const query='花火季度报表';
  const raw='账'.repeat(1998)+query+' 复核 报表😀';
  try{
   const key=randomUUID(),input={title:'表格',assetKind:'file' as const,sourceKind:'ai_chat' as const,parts:{raw}};
   const file=await service.createContentAsset(scope,input,key),id=file.contentAssetId;
   expect(file.parts.raw?.contentMarkdown).toBe(raw);
   const document=(await root.query(`SELECT d.*,p.content_markdown FROM content_asset_parts p JOIN file_documents d
     ON d.id=p.file_document_id WHERE p.content_asset_id=$1 AND p.part='raw'`,[id])).rows[0];
   expect(document.content_markdown).toBe('');
   expect(document.summary_markdown).toContain('原文位置');
   expect(await store.range(document,0,raw.length)).toBe(raw);
   expect(await service.readForChat(scope,id,{mode:'full'})).toMatchObject({
    text:raw,startOffset:0,endOffset:raw.length,nextOffset:null,truncated:false,
   });
   expect((await root.query('SELECT 1 FROM kb_content_asset_hybrid_builds WHERE source_id=$1',[id])).rowCount).toBe(0);
   const receipt=(await root.query('SELECT response_cipher FROM api_idempotency WHERE scope=$1 AND key=$2',[scope.userId,key])).rows[0];
   const cached=unseal<{parts:{raw:{contentMarkdown:string}};fileDocumentReceipt:string}>(receipt.response_cipher,fileConfig.appTokenSecret!);
   expect(cached).toMatchObject({parts:{raw:{contentMarkdown:''}},fileDocumentReceipt:document.id});
   expect(await service.createContentAsset(scope,input,key)).toEqual(file);
   const fileSearch=(text=query)=>service.search(scope,{query:text,mode:'hybrid',assetKinds:['file']});
   expect(await fileSearch()).toMatchObject({mode:'keyword',vectorStatus:'unavailable',results:[{ownerRef:{id},matchMode:'keyword'}]});
   const hits=await reader.query(scope,{query,documentKey:id});
   expect(hits.results[0]).toMatchObject({documentKey:id,content:expect.stringContaining(query)});
   for(const hit of hits.results)expect(hit.content).toBe(raw.slice(Number(hit.sourceStart),Number(hit.sourceEnd)));
   expect((await reader.query(scope,{query,mode:'dense',filters:{assetKinds:['file']}})).results).toEqual([]);
   expect((await service.search(stranger.scope,{query,assetKinds:['file']})).results).toEqual([]);
   expect((await service.search(scope,{query,sourceKinds:['ai_chat']})).results).toHaveLength(1);
   expect((await service.search(scope,{query,assetKinds:['file'],from:'2099-01-01',timeField:'created_at'})).results).toEqual([]);
   expect((await service.listContentAssets(scope,undefined,['file'],undefined,undefined,query)).items).toMatchObject([{contentAssetId:id}]);
   expect(embed).not.toHaveBeenCalled();
   expect(index).not.toHaveBeenCalled();
   const note=await service.createContentAsset(scope,{sourceKind:'home_upload',title:'笔记',assetKind:'creative',parts:{raw:query}},randomUUID());
   const noteBuild=await runContentAsset(note.contentAssetId);
   expect(noteBuild.snapshot.mode).toBe('hybrid');
   for(const mode of ['hybrid','keyword']){
    const result=await service.search(scope,{query,mode});
    expect(result.results.map(row=>row.ownerRef.id).sort()).toEqual([id,note.contentAssetId].sort());
   }
   expect(embed).toHaveBeenCalledTimes(1);
   const edited=await service.updateContentAsset(scope,id,{parts:{raw:'最新库存统计'}},file.etag,randomUUID());
   expect(edited.parts.raw?.contentMarkdown).toBe('最新库存统计');
   expect((await fileSearch()).results).toEqual([]);
   expect((await fileSearch('库存统计')).results).toHaveLength(1);
   expect(await service.createContentAsset(scope,input,key)).toEqual(file);
   await service.deleteContentAsset(scope,id,edited.etag,randomUUID());
   expect((await fileSearch('库存统计')).results).toEqual([]);
   const deleted=await service.getContentAsset(scope,id);
   await service.deleteContentAsset(scope,id,deleted.etag,randomUUID(),true);
   expect((await fileSearch('库存统计')).results).toHaveLength(1);
  }finally{await reader.close();}
 },60_000);
 it('initializes knowledge metadata and the sparse dictionary with no physical FKs',async()=>{
  const cols=await root.query("SELECT table_name,column_name FROM information_schema.columns WHERE table_schema='public' AND table_name LIKE 'kb_%'");
  expect(new Set(cols.rows.map(r=>r.table_name))).toEqual(new Set(['kb_content_asset_hybrid_builds','kb_content_asset_hybrid_chunks','kb_document_keyword_builds','kb_document_keyword_chunks','kb_lexical_terms']));expect(cols.rows.some(r=>['content','embedding_text','embedding_vector'].includes(r.column_name))).toBe(false);
  expect(Number((await root.query("SELECT count(*) FROM pg_constraint WHERE contype='f' AND connamespace='public'::regnamespace")).rows[0].count)).toBe(0);
  for(const name of ['document_ingestion_chunks','rag_child_chunks','text_ingestion_chunks','rag_chunks','note_index_state','note_index_jobs'])expect((await root.query('SELECT to_regclass($1) name',[name])).rows[0].name).toBeNull();
 });
 it('automatically indexes real content asset raw content and serves all recall modes through only the content asset collection',async()=>{
  const f=await create();await runContentAsset(f.contentAsset.contentAssetId);
  const index=vi.fn(factory);
  const query=new RagQueryService(pool,config,{index,embedding:queryEmbedding});
  try{
   for(const mode of ['keyword','dense','hybrid'] as const){
    const result=await query.query(f.scope,{query:'MVCC',mode,documentKey:f.contentAsset.contentAssetId});
    expect(result.results[0]).toMatchObject({documentKey:f.contentAsset.contentAssetId,part:'raw',
     partRevisionId:f.contentAsset.parts.raw!.partRevisionId,revisionId:f.contentAsset.contentAssetRevisionId});
   }
   const target=snapshotForSource(config,'content_asset','markdown').target;
   expect(new Set(index.mock.calls.map(([snapshot])=>snapshot.target.collection))).toEqual(new Set([target.collection]));
  }finally{await query.close();}
  expect((await root.query('SELECT * FROM kb_content_asset_hybrid_chunks WHERE build_id=$1',[(await latest(f.contentAsset.contentAssetId)).id])).rows.every(r=>r.index_status==='ready')).toBe(true);
 });
 it.each(['数据库','MVCC','B-tree 索引'])('recalls Chinese/English/mixed BM25 %s without any model calls',async query=>{
  const f=await create();await runContentAsset(f.contentAsset.contentAssetId);const embed=vi.fn(()=>{throw new Error('MODEL_CALLED');});
  const q=new RagQueryService(pool,{...config,rag:{...config.rag,embeddingApiKey:undefined}},{index:factory,embedding:{model:'qwen3.7-text-embedding-flash',dimensions:1024,embed},rerank:{rerank:async()=>{throw new Error('RERANK_CALLED');}}});
  try{expect((await q.query(f.scope,{query,mode:'keyword',documentKey:f.contentAsset.contentAssetId})).results.length).toBeGreaterThan(0);expect(embed).not.toHaveBeenCalled();}finally{await q.close();}
 });
 it('uses the App search part/revision identity and preserves permission filters',async()=>{
  const f=await create();await runContentAsset(f.contentAsset.contentAssetId);const r=await assets.search(f.scope,{query:'MVCC',mode:'hybrid'});
  expect(r.results[0]).toMatchObject({part:'raw',revisionId:f.contentAsset.contentAssetRevisionId,ownerRef:{id:f.contentAsset.contentAssetId}});
  const read=await assets.contentAssetPart(f.scope,f.contentAsset.contentAssetId,r.results[0]!.part);expect(read.partRevisionId).toBe(f.contentAsset.parts.raw!.partRevisionId);
  const other=await fixture();expect((await assets.search(other.scope,{query:'MVCC'})).results).toEqual([]);
  expect((await queries.query(other.scope,{query:'MVCC',documentKey:f.contentAsset.contentAssetId})).results).toEqual([]);
  const folder=await assets.createFolder(f.scope,{displayName:'Search placement'},randomUUID());
  await assets.updateContentAsset(f.scope,f.contentAsset.contentAssetId,{folderId:folder.folderId},f.contentAsset.etag,randomUUID());
  const filtered=()=>assets.search(f.scope,{query:'MVCC',folderIds:[folder.folderId]});
  expect((await filtered()).results.map(hit=>hit.ownerRef.id)).toEqual([f.contentAsset.contentAssetId]);
  await assets.deleteFolder(f.scope,folder.folderId,folder.etag,randomUUID());
  expect((await filtered()).results).toEqual([]);
  expect((await assets.search(f.scope,{query:'MVCC'})).results.map(hit=>hit.ownerRef.id)).toEqual([f.contentAsset.contentAssetId]);
  const deletedFolder=await assets.getFolder(f.scope,folder.folderId);
  await assets.deleteFolder(f.scope,folder.folderId,deletedFolder.etag,randomUUID(),true);
  expect((await filtered()).results.map(hit=>hit.ownerRef.id)).toEqual([f.contentAsset.contentAssetId]);
 });
 it('retrieves two indexed assets by default and confines keyword follow-ups to their document key', async () => {
  const owner = await fixture();
  const [policy, guide] = await Promise.all([
   assets.createContentAsset(owner.scope, {sourceKind:'home_upload', title: '售后政策', parts: { raw: '# 售后政策\n\n退货时限为七天。' } }, randomUUID()),
   assets.createContentAsset(owner.scope, {sourceKind:'home_upload', title: '门店指南', parts: { raw: '# 门店指南\n\n退货请出示凭证 QZ417。' } }, randomUUID()),
  ]);
  await runContentAsset(policy.contentAssetId);
  await runContentAsset(guide.contentAssetId);
  const broad = await queries.query(owner.scope, { query: '退货' });
  expect(broad.mode).toBe('hybrid');
  expect(new Set(broad.results.map(hit => hit.title))).toEqual(new Set([policy.title, guide.title]));
  const scoped = await queries.query(owner.scope, { query: '退货', mode: 'keyword', documentKey: policy.contentAssetId });
  expect(scoped.results[0]).toMatchObject({ documentKey: policy.contentAssetId, title: policy.title, content: expect.stringContaining('七天') });
  expect(scoped.results.every(hit => hit.documentKey === policy.contentAssetId)).toBe(true);
  const missed = await queries.query(owner.scope, { query: 'QZ417', mode: 'keyword', documentKey: policy.contentAssetId });
  expect(missed.results).toEqual([]);
 });
 it('RAG selection: pushes the complete authorized folder and tag set past the 1000-point window',async()=>{
  const {scope}=await fixture(), foreign=await fixture();
  const folder=await assets.createFolder(scope,{displayName:'Narrow'},randomUUID());
  const raw='selectiveneedle authorized evidence';
  const asset=await assets.createContentAsset(scope,{sourceKind:'home_upload',title:'Eligible',folderId:folder.folderId,parts:{raw}},randomUUID());
  const tags=await assets.contentAssetTags(scope,asset.contentAssetId);
  const tagged=await assets.replaceContentAssetTags(scope,asset.contentAssetId,['Narrow'],tags.tagEtag,randomUUID());
  const build=await runContentAsset(asset.contentAssetId);
  const {point_id}=(await root.query<{point_id:string}>('SELECT point_id FROM kb_content_asset_hybrid_chunks WHERE build_id=$1',[build.id])).rows[0]!;
  const crowded=Array.from({length:1000},(_,i)=>({chunkKey:'unmatched-'+i,score:1001-i}));
  const recall=(options:SearchOptions)=>options.filter?.sourceIds?.includes(asset.contentAssetId)
   ?[{chunkKey:point_id,score:1002},...crowded].slice(0,options.limit):crowded.slice(0,options.limit);
  const search=vi.fn(async (_vector:readonly number[],options:SearchOptions)=>recall(options));
  const searchKeyword=vi.fn(async (_query:string,options:SearchOptions)=>recall(options));
  const index=vi.fn(()=>({...mockKnowledgeIndex(),search,searchKeyword}));
  const embed=vi.fn(async()=>[Array<number>(1024).fill(1)]);
  const query=new RagQueryService(pool,config,{index,embedding:{model:'fixture',dimensions:1024,embed}});
  const app=new ContentAssetService(pool,config.appTokenSecret!,config,query);
  const input={query:'selectiveneedle',mode:'hybrid',limit:2,folderIds:[folder.folderId],tagIds:[tagged.tags[0]!.tagId]};
  try{
   expect((await app.search(foreign.scope,input)).results).toEqual([]);
   expect(embed).not.toHaveBeenCalled();expect(index).not.toHaveBeenCalled();
   expect((await app.search(scope,input)).results.map(hit=>hit.ownerRef.id)).toEqual([asset.contentAssetId]);
   expect(search).toHaveBeenCalledTimes(1);
   expect(search).toHaveBeenCalledWith(expect.any(Array),expect.objectContaining({filter:{sourceIds:[asset.contentAssetId]}}));
   expect(searchKeyword).toHaveBeenCalledExactlyOnceWith('selectiveneedle',expect.objectContaining({filter:{sourceIds:[asset.contentAssetId]}}));
  }finally{await query.close();}
 });
 it('RAG selection: uses all 256 authorized IDs and falls back on count or filter bytes without truncating',async()=>{
  const {scope}=await fixture();
  const folder=await assets.createFolder(scope,{displayName:'Bounded selection'},randomUUID());
  const asset=await assets.createContentAsset(scope,{sourceKind:'home_upload',title:'Indexed',folderId:folder.folderId,parts:{raw:'boundneedle'}},randomUUID());
  const build=await runContentAsset(asset.contentAssetId);
  const hit=(await root.query<{point_id:string}>('SELECT point_id FROM kb_content_asset_hybrid_chunks WHERE build_id=$1',[build.id])).rows[0]!;
  const milvus=process.env.TEST_MILVUS_ADDRESS?requireIndexKind(factory(build.snapshot),'hybrid'):undefined;
  const searchKeyword=vi.fn(async (term:string,options:SearchOptions)=>{
   expect(options.scope).toEqual({userId:scope.userId,accountWide:true});
   if(milvus)return milvus.searchKeyword(term,options);
   return options.filter?.sourceIds&&!options.filter.sourceIds.includes(asset.contentAssetId)?[]:[{chunkKey:hit.point_id,score:1}];
  });
  const index=()=>({...mockKnowledgeIndex(),searchKeyword});
  const query=new RagQueryService(pool,config,{index}),short=new RagQueryService(pool,config,{index,limits:{assetFilterBytes:40}});
  const input={query:'boundneedle',mode:'keyword',filters:{folderIds:[folder.folderId],sourceKinds:['home_upload']}} as const;
  const run=(service:RagQueryService)=>service.query(scope,{...input,filters:{...input.filters,folderIds:[...input.filters.folderIds],sourceKinds:[...input.filters.sourceKinds]}});
  const insert=async (count:number)=>root.query(`INSERT INTO content_assets(content_asset_id,user_id,title,content_asset_revision_id,etag,folder_id,source_kind)
   SELECT gen_random_uuid(),$1,'Unindexed',gen_random_uuid(),'fixture',$2,'home_upload' FROM generate_series(1,$3::integer)`,[scope.userId,folder.folderId,count]);
  try{
   expect((await run(short)).results[0]?.documentKey).toBe(asset.contentAssetId);
   expect(searchKeyword.mock.lastCall?.[1].filter?.sourceIds).toBeUndefined();
   await insert(255);
   expect((await run(query)).results[0]?.documentKey).toBe(asset.contentAssetId);
   expect(searchKeyword.mock.lastCall?.[1].filter?.sourceIds).toHaveLength(256);
   expect(searchKeyword.mock.lastCall?.[1].filter?.sourceIds).toContain(asset.contentAssetId);
   await insert(1);
   expect((await run(query)).results[0]?.documentKey).toBe(asset.contentAssetId);
   expect(searchKeyword.mock.lastCall?.[1].filter?.sourceIds).toBeUndefined();
   expect(searchKeyword).toHaveBeenCalledTimes(3);
  }finally{await Promise.all([query.close(),short.close(),milvus?.close()]);}
 });
 it.each([20,120])('RAG selection: widens once when %i chunks of one source crowd a distinct-asset list',async chunkCount=>{
  const {scope}=await fixture();
  const body='distinctneedle in the canonical body';
  const sources=await Promise.all(['Long','Other','Third'].map(async title=>{
   const asset=await assets.createContentAsset(scope,{sourceKind:'home_upload',title,parts:{raw:body}},randomUUID());
   const build=await runContentAsset(asset.contentAssetId);
   const {point_id}=(await root.query<{point_id:string}>('SELECT point_id FROM kb_content_asset_hybrid_chunks WHERE build_id=$1',[build.id])).rows[0]!;
   return {asset,build,point_id};
  }));
  const long=sources[0]!;
  await root.query(`INSERT INTO kb_content_asset_hybrid_chunks(build_id,ordinal,point_id,source_start,source_end,core_start,core_end,
    input_hash,token_count,content_hash,char_count,index_status)
    SELECT build_id,n,'long-extra-'||n,source_start,source_end,core_start,core_end,input_hash,token_count,content_hash,char_count,'ready'
    FROM kb_content_asset_hybrid_chunks CROSS JOIN generate_series(1,$2::int-1) n WHERE build_id=$1 AND ordinal=0`,[long.build.id,chunkCount]);
  await root.query('UPDATE kb_content_asset_hybrid_builds SET chunk_count=$2 WHERE id=$1',[long.build.id,chunkCount]);
  const ids=[long.point_id,...Array.from({length:chunkCount-1},(_,i)=>'long-extra-'+(i+1)),...sources.slice(1).map(source=>source.point_id)];
  let deleteDuringRefill=false;
  const searchKeyword=vi.fn(async (_query:string,options:SearchOptions)=>{
   if(deleteDuringRefill&&options.limit===40)
    await assets.deleteContentAsset(scope,long.asset.contentAssetId,long.asset.etag,randomUUID());
   return ids.slice(0,options.limit).map((chunkKey,i)=>({chunkKey,score:ids.length-i}));
  });
  const query=new RagQueryService(pool,config,{index:()=>({...mockKnowledgeIndex(),searchKeyword})});
  const app=new ContentAssetService(pool,config.appTokenSecret!,config,query);
  try{
   expect((await app.search(scope,{query:'distinctneedle',limit:3})).results.map(hit=>hit.ownerRef.id)).toEqual(sources.slice(0,chunkCount===20?3:1).map(source=>source.asset.contentAssetId));
   expect(searchKeyword.mock.calls.map(([,options])=>options.limit)).toEqual([20,40]);
   expect((await query.query(scope,{query:'distinctneedle',mode:'keyword',topK:3})).results.map(hit=>hit.documentKey)).toEqual(Array(3).fill(long.asset.contentAssetId));
   deleteDuringRefill=true;
   expect((await app.search(scope,{query:'distinctneedle',limit:2})).results.map(hit=>hit.ownerRef.id))
    .toEqual(sources.slice(0,chunkCount===20?2:1).map(source=>source.asset.contentAssetId));
  }finally{await query.close();}
 });
 it('keeps already-selected excerpts after a folder move and omits a source deleted before body lookup',async()=>{
  const {scope}=await fixture();
  const folder=await assets.createFolder(scope,{displayName:'Filter snapshot'},randomUUID());
  const asset=await assets.createContentAsset(scope,{sourceKind:'home_upload',title:'Moving article',folderId:folder.folderId,parts:{raw:'moving evidence'}},randomUUID());
  const build=await runContentAsset(asset.contentAssetId);
  const {rows:[point]}=await root.query<{point_id:string}>('SELECT point_id FROM kb_content_asset_hybrid_chunks WHERE build_id=$1',[build.id]);
  const lookup={sourceType:'content_asset' as const,input:{filters:{folderIds:[folder.folderId]}},snapshot:build.snapshot};
  const candidates=()=>listPublishedBuilds(pool,scope,{...lookup,pointIds:[point!.point_id]});
  const selected=await candidates();
  expect(selected.map(row=>row.id)).toEqual([build.id]);
  const body=()=>listPublishedBuilds(pool,scope,{...lookup,ids:selected.map(row=>row.id),bodyByteLimit:100});
  const moved=await assets.updateContentAsset(scope,asset.contentAssetId,{folderId:null},asset.etag,randomUUID());
  expect(await candidates()).toEqual([]);
  expect((await body()).map(row=>row.source_body)).toEqual(['moving evidence']);
  const {scope:other}=await fixture();
  expect(await listPublishedBuilds(pool,other,{...lookup,ids:[build.id],bodyByteLimit:100})).toEqual([]);
  await assets.deleteContentAsset(scope,asset.contentAssetId,moved.etag,randomUUID());
  expect(await body()).toEqual([]);
 });
 it('RAG selection: returns the current article title for an older indexed hit in one candidate lookup',async()=>{
  const f=await create('revisionneedle old raw evidence');await runContentAsset(f.contentAsset.contentAssetId);
  let changed=false;
  const searchPool=new Proxy(pool,{get(target,property){
   if(property==='query')return target.query.bind(target);
   if(property==='connect')return async()=>{
    const connection=await pool.connect();
    return new Proxy(connection,{get(client,key){
     if(key==='query')return async (statement:string,...args:unknown[])=>{
      if(!changed&&statement.includes('asset.title')){
       changed=true;
       await assets.updateContentAsset(f.scope,f.contentAsset.contentAssetId,
        {title:'New title',parts:{raw:'replacement raw evidence'}},f.contentAsset.etag,randomUUID());
      }
      return Reflect.apply(client.query,client,[statement,...args]);
     };
     const value=Reflect.get(client,key);
     return typeof value==='function'?value.bind(client):value;
    }});
   };
   return Reflect.get(target,property);
  }});
  const query=new RagQueryService(searchPool,config,{index:factory});
  const app=new ContentAssetService(searchPool,config.appTokenSecret!,config,query);
  try{
   const result=await app.search(f.scope,{query:'revisionneedle'});
   expect(changed).toBe(true);
   expect(result.results).toEqual([expect.objectContaining({ownerRef:{kind:'content_asset',id:f.contentAsset.contentAssetId},title:'New title',staleSource:true})]);
  }finally{await query.close();}
 });
 it('RAG selection: deletion during preview affects the next read without restarting the in-flight search',async()=>{
  const {scope}=await fixture(),imageId=randomUUID();
  await root.query(`INSERT INTO resources(resource_id,user_id,file_name,mime_type,size_bytes,sha256,object_key,object_version,storage_driver,storage_bucket,status)
    VALUES($1,$2,'fixture.png','image/png',1,$3,$1,'fixture','aliyun-oss',$4,'ready')`,[imageId,scope.userId,'a'.repeat(64),imageConfig.storageAliyunOss!.bucket]);
  const first=await imageAssets.createContentAsset(scope,{sourceKind:'home_upload',title:'Removed',parts:{raw:`previewrefill ![图](asset://${imageId})`}},randomUUID());
  const fallback=await assets.createContentAsset(scope,{sourceKind:'home_upload',title:'Replacement',parts:{raw:'previewrefill valid second asset'}},randomUUID());
  const builds=await Promise.all([runContentAsset(first.contentAssetId),runContentAsset(fallback.contentAssetId)]);
  const hits=await Promise.all(builds.map(async (build,i)=>{
   const {point_id}=(await root.query<{point_id:string}>('SELECT point_id FROM kb_content_asset_hybrid_chunks WHERE build_id=$1',[build.id])).rows[0]!;
   return {chunkKey:point_id,score:2-i};
  }));
  const resolveImages=vi.fn(async()=>{
   await imageAssets.deleteContentAsset(scope,first.contentAssetId,first.etag,randomUUID());
   return new Map();
  });
  const service=new RagQueryService(pool,config,{index:()=>({...mockKnowledgeIndex(),searchKeyword:async()=>hits}),resolveImages});
  try{
   expect((await service.query(scope,{query:'previewrefill',mode:'keyword',assetMode:'links',topK:1})).results)
    .toEqual([expect.objectContaining({documentKey:first.contentAssetId})]);
   expect((await service.query(scope,{query:'previewrefill',mode:'keyword',assetMode:'links',topK:1})).results)
    .toEqual([expect.objectContaining({documentKey:fallback.contentAssetId,content:'previewrefill valid second asset'})]);
   expect(resolveImages).toHaveBeenCalledTimes(1);
  }finally{await service.close();}
 });
 it('requires trusted user/session scope and rejects retired credentials for the Agent contract',async()=>{
  const f=await create();await runContentAsset(f.contentAsset.contentAssetId);
  const api=await buildApiServer({config,ragQueryDependencies:{index:factory,embedding:{model:'qwen3.7-text-embedding-flash',dimensions:1024,embed:async t=>kbEmbedding(config,snapshotForSource(config,'content_asset','markdown')).embed(t)}}});
  try{
   const payload={query:'MVCC',mode:'keyword',topK:5};
   for(const headers of [{},{authorization:'Bearer '+f.bearer},{'x-huahuo-service-key':'retired-service-key'}])expect((await api.inject({method:'POST',url:'/internal/v1/rag/query',headers,payload})).statusCode).toBe(401);
   const r=await api.inject({method:'POST',url:'/internal/v1/rag/query',headers:fixtureScopeHeaders(f.bearer),payload});
   expect(r.statusCode,r.body).toBe(200);expect(r.json().data.results.some((r:{documentKey:string})=>r.documentKey===f.contentAsset.contentAssetId)).toBe(true);
   const detail=await api.inject({method:'GET',url:`/api/v1/content-assets/${f.contentAsset.contentAssetId}?revisionId=${f.contentAsset.contentAssetRevisionId}`,headers:{...fixtureScopeHeaders(f.bearer)}});
   expect(detail.statusCode,detail.body).toBe(200);expect(detail.json().data.contentAssetRevisionId).toBe(f.contentAsset.contentAssetRevisionId);
   const part=await api.inject({method:'GET',url:`/api/v1/content-assets/${f.contentAsset.contentAssetId}/parts/raw`,headers:{...fixtureScopeHeaders(f.bearer)}});
   expect(part.statusCode,part.body).toBe(200);expect(part.json().data.partRevisionId).toBe(f.contentAsset.parts.raw!.partRevisionId);
   const wrong=await api.inject({method:'GET',url:`/api/v1/content-assets/${f.contentAsset.contentAssetId}?revisionId=${randomUUID()}`,headers:{...fixtureScopeHeaders(f.bearer)}});expect(wrong.statusCode).toBe(409);

  }finally{await api.close();}
 });
 it('reuses unchanged physical points on local edit, hides invalid revision immediately, and retires old-only points',async()=>{
  const original='# Stable\n'+('stable MVCC 文本。'.repeat(30))+'\n\n# Edit\nchange A';const f=await create(original);const old=await runContentAsset(f.contentAsset.contentAssetId);
  const oldIds=(await root.query('SELECT point_id FROM kb_content_asset_hybrid_chunks WHERE build_id=$1',[old.id])).rows.map(r=>r.point_id);
  const changed=await assets.updateContentAsset(f.scope,f.contentAsset.contentAssetId,{parts:{raw:original.replace('change A','change B')}},f.contentAsset.etag,randomUUID());
  expect((await queries.query(f.scope,{query:'MVCC',documentKey:f.contentAsset.contentAssetId})).results).toEqual([]);
  const next=await runContentAsset(f.contentAsset.contentAssetId);const newIds=(await root.query('SELECT point_id FROM kb_content_asset_hybrid_chunks WHERE build_id=$1',[next.id])).rows.map(r=>r.point_id);
  expect(newIds.some(id=>oldIds.includes(id))).toBe(true);expect(newIds.some(id=>!oldIds.includes(id))).toBe(true);
  expect((await queries.query(f.scope,{query:'MVCC',mode:'keyword',documentKey:f.contentAsset.contentAssetId})).results[0]!.partRevisionId).toBe(changed.parts.raw!.partRevisionId);
  expect((await root.query('SELECT published FROM kb_content_asset_hybrid_builds WHERE id=$1',[old.id])).rows[0].published).toBe(false);
 });
 it.each(process.env.TEST_MILVUS_ADDRESS?(['bm25','sparse-v1'] as const):(['bm25'] as const))('RAG diff embeds only a changed section and removes obsolete points using %s after editing and deleting a section',async indexLayout=>{
  const settings={...config,kb:{...config.kb,indexLayout}};
  const workerSettings={...workerConfig,kb:{...workerConfig.kb,indexLayout}};
  const assetService=new ContentAssetService(pool,settings.appTokenSecret!,settings);
  const scopedFactory:IndexFactory=snapshot=>indexLayout==='sparse-v1'?knowledgeIndex(workerSettings,snapshot,undefined,wp):factory(snapshot);
  const sections=['# First\n\nanchoralpha durable text\n\n','# Edit\n\nrevisionold material\n\n',
   '# Remove\n\nretiredsection material\n\n','# Last\n\nanchoromega durable text'];
  const original=sections.join('');
  const f=await fixture();
  const created=await assetService.createContentAsset(f.scope,{sourceKind:'home_upload',title:'Diff',parts:{raw:original}},randomUUID());
  const assetId=created.contentAssetId;
  const embedded:string[]=[];
  const indexer=new ContentAssetIndexJobs(wp,workerSettings,{index:scopedFactory,embedding:snapshot=>{
   const model=kbEmbedding(config,snapshot);
   return {...model,embed:async texts=>{embedded.push(...texts);return model.embed(texts);}};
  }});
  const pointIds=async(buildId:string)=>(await root.query<{point_id:string}>(
   'SELECT point_id FROM kb_content_asset_hybrid_chunks WHERE build_id=$1 ORDER BY ordinal',[buildId]
  )).rows.map(row=>row.point_id);
  const client=process.env.TEST_MILVUS_ADDRESS?createMilvusClient(config.milvus):undefined;
  const present=async(ids:string[])=>{
   if(!client)return ids.filter(id=>memory.points.has(id)).sort();
   // Match the adapter's wire value because the SDK treats numeric Strong=0 as unset.
   const result=await client.query({collection_name:snapshotForSource(settings,'content_asset','markdown').target.collection,
    filter:`chunk_id in [${ids.map(id=>JSON.stringify(id)).join(',')}]`,output_fields:['chunk_id'],
    consistency_level:'Strong' as unknown as ConsistencyLevelEnum});
   expect(result.status.error_code).toBe('Success');
   return result.data.map(row=>String(row.chunk_id)).sort();
  };
  try{
   await client?.connectPromise;
   const initial=await runContentAsset(assetId,indexer);
   const initialIds=await pointIds(initial.id);
   expect(initialIds).toHaveLength(4);
   expect(embedded).toHaveLength(4);
   expect(await present(initialIds)).toEqual([...initialIds].sort());

   embedded.length=0;
   const edited=original.replace('revisionold','revisionnew');
   const update=await assetService.updateContentAsset(f.scope,assetId,{parts:{raw:edited}},created.etag,randomUUID());
   const editedIds=await pointIds((await runContentAsset(assetId,indexer)).id);
   expect(embedded).toEqual([expect.stringContaining('revisionnew')]);
   expect(editedIds).toHaveLength(4);
   expect(editedIds.filter((_id,ordinal)=>ordinal!==1)).toEqual(initialIds.filter((_id,ordinal)=>ordinal!==1));
   expect(editedIds[1]).not.toBe(initialIds[1]);
   expect(await present([...new Set([...initialIds,...editedIds])])).toEqual([...editedIds].sort());

   embedded.length=0;
   const remaining=edited.replace(sections[2]!,'');
   const saved=await assetService.updateContentAsset(f.scope,assetId,{parts:{raw:remaining}},update.etag,randomUUID());
   const remainingIds=await pointIds((await runContentAsset(assetId,indexer)).id);
   expect(remainingIds).toEqual(editedIds.filter((_id,ordinal)=>ordinal!==2));
   expect(embedded).toHaveLength(0);
   expect(await present(editedIds)).toEqual([...remainingIds].sort());
   await assertAssetConsistency(assetId,f.scope.userId,remaining,saved.parts.raw!.partRevisionId);
  }finally{await client?.closeConnection();}
 });
 it('deduplicates repeated source intent and never publishes a late task',async()=>{
  const f=await create('first revision');const first=await latest(f.contentAsset.contentAssetId);
  await transactionForSchedule(f);expect((await latest(f.contentAsset.contentAssetId)).id).toBe(first.id);
  const a=await vi.waitFor(async()=>{const claimed=await engine.claim(first.task_id,randomUUID());expect(claimed).toBeTruthy();return claimed!;});await assets.updateContentAsset(f.scope,f.contentAsset.contentAssetId,{parts:{raw:'second revision'}},f.contentAsset.etag,randomUUID());
  await expect(jobs.execute(a!)).rejects.toThrow('KB_SOURCE_SUPERSEDED');await runContentAsset(f.contentAsset.contentAssetId);
  expect((await queries.query(f.scope,{query:'second',mode:'keyword',documentKey:f.contentAsset.contentAssetId})).results.length).toBeGreaterThan(0);
 });
 it('RAG ownership: concurrent schedules replace an exhausted build owner once', async () => {
  const f=await create('orphaned build evidence');
  const id=f.contentAsset.contentAssetId, first=await latest(id);
  await root.query('UPDATE tasks SET max_attempts=1 WHERE id=$1',[first.task_id]);
  expect(await engine.fail(await claimTask(first.task_id),'KB_TEMPORARY_FAILURE',true)).toBe(true);
  const before=await indexing.listContentAssetJobs(f.scope,id);
  await Promise.all(Array.from({length:8},()=>transactionForSchedule(f)));
  const replacement=await latest(id);
  expect(replacement).toMatchObject({id:first.id,source_revision:first.source_revision});
  expect(replacement.task_id).not.toBe(first.task_id);
  expect(before.items).toEqual([expect.objectContaining({jobId:first.task_id,status:'failed'})]);
  const {rows:active}=await root.query(`SELECT t.id,t.state,o.status AS delivery FROM tasks t
   JOIN task_outbox o ON o.task_id=t.id AND o.status IN ('pending','delivering')
   WHERE t.user_id=$1 AND t.kind='kb.content-asset-index'`,[f.scope.userId]);
  expect(active).toEqual([{id:replacement.task_id,state:'queued',delivery:'pending'}]);
  await runBuild(replacement,jobs);
  expect((await queries.query(f.scope,{query:'orphaned build',documentKey:id,mode:'keyword'})).results)
   .toEqual([expect.objectContaining({content:'orphaned build evidence'})]);
 });
 it('RAG ownership: scheduling retains the owner of a failed build with a live retry', async () => {
  const f=await create('retrying build evidence');
  const id=f.contentAsset.contentAssetId, first=await latest(id), attempt=await claimTask(first.task_id);
  const failing=new ContentAssetIndexJobs(wp,workerConfig,{...deps,index:()=>mockKnowledgeIndex(),embedding:()=>{
   throw new Error('temporary embedding failure');
  }});
  await expect(failing.execute(attempt)).rejects.toThrow('temporary embedding failure');
  expect(await engine.fail(attempt,'KB_INDEX_FAILED',true)).toBe(true);
  const retry=(await root.query('SELECT id,state,attempt_no,max_attempts,available_at FROM tasks WHERE id=$1',[first.task_id])).rows[0];
  expect(retry.state).toBe('retry_scheduled');
  await Promise.all(Array.from({length:8},()=>transactionForSchedule(f)));
  expect((await latest(id)).task_id).toBe(first.task_id);
  expect((await root.query(`SELECT id,state,attempt_no,max_attempts,available_at FROM tasks
   WHERE user_id=$1 AND kind='kb.content-asset-index'`,[f.scope.userId])).rows).toEqual([retry]);
  await runBuild(first,jobs);
  expect(await latest(id)).toMatchObject({task_id:first.task_id,published:true});
 });
 it('RAG ownership: a missing owner is repaired and a permanent failure stays terminal', async () => {
  const f=await create('repaired source evidence');
  const id=f.contentAsset.contentAssetId, first=await latest(id);
  expect(await engine.fail(await claimTask(first.task_id),'KB_SOURCE_INVALID',false)).toBe(true);
  await transactionForSchedule(f);
  expect((await latest(id)).task_id).toBe(first.task_id);
  const missing=randomUUID();
  await root.query('UPDATE kb_content_asset_hybrid_builds SET task_id=$2 WHERE id=$1',[first.id,missing]);
  const before=await indexing.listContentAssetJobs(f.scope,id);
  await transactionForSchedule(f);
  const next=await latest(id);
  expect(next.task_id).not.toBe(missing);
  expect(before.items).toEqual([expect.objectContaining({jobId:missing,status:'failed'})]);
  await runBuild(next,jobs);
  expect(await latest(id)).toMatchObject({task_id:next.task_id,published:true});
 });
 it('RAG ownership: restoration replaces an attempt that stopped while the source was deleted',async()=>{
  const body='restoreevidence first build';
  const {scope,contentAsset}=await create(body),id=contentAsset.contentAssetId,prior=await latest(id);
  await assets.deleteContentAsset(scope,id,contentAsset.etag,randomUUID());
  const attempt=await claimTask(prior.task_id);
  await expect(jobs.execute(attempt)).rejects.toMatchObject({code:'KB_SOURCE_SUPERSEDED',retryable:false});
  expect(await engine.fail(attempt,'KB_SOURCE_SUPERSEDED',false)).toBe(true);
  const deleted=await assets.getContentAsset(scope,id);
  await assets.deleteContentAsset(scope,id,deleted.etag,randomUUID(),true);
  const replacement=await latest(id);
  expect(replacement).toMatchObject({id:prior.id,source_revision:prior.source_revision});
  expect(replacement.task_id).not.toBe(prior.task_id);
  await runBuild(replacement,jobs);
  await assertAssetConsistency(id,scope.userId,body,prior.source_revision);
 });
 it('RAG ownership: restoration keeps a live retry and rebuilds points removed by cleanup',async()=>{
  const body='# A\nretainalpha\n\n# B\nrestorebeta\n\n# C\nrestoregamma';
  const {scope,contentAsset}=await create(body),id=contentAsset.contentAssetId;
  const retry=await latest(id),attempt=await claimTask(retry.task_id);
  const failing=new ContentAssetIndexJobs(wp,workerConfig,{...deps,embedding:snapshot=>{
   const adapter=kbEmbedding(config,snapshot);
   const embed=vi.fn((texts:string[])=>adapter.embed(texts))
    .mockRejectedValueOnce(Object.assign(new Error('TEST_EMBED_RETRY'),{retryable:true}));
   return {...adapter,embed};
  }});
  await expect(failing.execute(attempt)).rejects.toMatchObject({code:'KB_INDEX_PARTIAL_FAILURE',retryable:true});
  expect(await engine.fail(attempt,'KB_INDEX_PARTIAL_FAILURE',true)).toBe(true);
  expect((await readAssetPoints(id,scope.userId)).length).toBeGreaterThan(0);
  await assets.deleteContentAsset(scope,id,contentAsset.etag,randomUUID());
  await runAssetCleanup(scope.userId);
  expect(await readAssetPoints(id,scope.userId)).toEqual([]);
  const deleted=await assets.getContentAsset(scope,id);
  await assets.deleteContentAsset(scope,id,deleted.etag,randomUUID(),true);
  expect((await latest(id)).task_id).toBe(retry.task_id);
  await runBuild(retry,jobs);
  await assertAssetConsistency(id,scope.userId,body,retry.source_revision);
 },20_000);
 it.each(['removed chunk','ordinal gap'] as const)('RAG plan: %s blocks publication and preserves the prior build',async damage=>{
  const {scope,contentAsset}=await create('prior release evidence'),id=contentAsset.contentAssetId;
  const prior=await runContentAsset(id);
  await assets.updateContentAsset(scope,id,{parts:{raw:'candidate release evidence'}},contentAsset.etag,randomUUID());
  const next=await latest(id),index=mockKnowledgeIndex();
  const upsert:HybridIndex['upsert']=async(points,options)=>{
   await index.upsert(points,options);
   const changed=damage==='removed chunk'
    ? await root.query('DELETE FROM kb_content_asset_hybrid_chunks WHERE build_id=$1',[next.id])
    : await root.query('UPDATE kb_content_asset_hybrid_chunks SET ordinal=7 WHERE build_id=$1',[next.id]);
   expect(changed.rowCount).toBe(1);
  };
  const worker=new ContentAssetIndexJobs(wp,workerConfig,{...deps,index:()=>({...index,upsert})});
  await expect(worker.execute(await claimTask(next.task_id))).rejects.toMatchObject({code:'KB_PLAN_INCOMPLETE',retryable:false});
  expect(index.points.size).toBe(1);
  expect((await root.query('SELECT published,status FROM kb_content_asset_hybrid_builds WHERE id=$1',[prior.id])).rows)
   .toEqual([{published:true,status:'ready'}]);
  expect((await root.query('SELECT published,status,error_code FROM kb_content_asset_hybrid_builds WHERE id=$1',[next.id])).rows)
   .toEqual([{published:false,status:'failed',error_code:'KB_PLAN_INCOMPLETE'}]);
  expect((await queries.query(scope,{query:'candidate release',documentKey:id,mode:'keyword'})).results).toEqual([]);
 });
 it.each(['pending','ready'] as const)('RAG plan: checks the persisted model input of %s chunks on retry',async status=>{
  const {scope,contentAsset}=await create('# A\nmodeldelta\n\n# B\nmodelbeta\n\n# C\nmodelgamma'),id=contentAsset.contentAssetId;
  const build=await latest(id),attempt=await claimTask(build.task_id),index=mockKnowledgeIndex();
  const failing=new ContentAssetIndexJobs(wp,workerConfig,{...deps,index:()=>index,embedding:snapshot=>{
   const adapter=kbEmbedding(config,snapshot);
   const embed=vi.fn((texts:string[])=>adapter.embed(texts))
    .mockRejectedValueOnce(Object.assign(new Error('TEST_EMBED_RETRY'),{retryable:true}));
   return {...adapter,embed};
  }});
  await expect(failing.execute(attempt)).rejects.toMatchObject({code:'KB_INDEX_PARTIAL_FAILURE',retryable:true});
  expect(await engine.fail(attempt,'KB_INDEX_PARTIAL_FAILURE',true)).toBe(true);
  const change=await root.query(`UPDATE kb_content_asset_hybrid_chunks SET input_hash=$2 WHERE build_id=$1 AND index_status=$3`,
   [build.id,createHash('sha256').update('same body with different embedding context').digest('hex'),status]);
  expect(change.rowCount).toBeGreaterThan(0);
  const priorPoints=index.points.size;
  const embedding=vi.fn(deps.embedding);
  const retry=new ContentAssetIndexJobs(wp,workerConfig,{...deps,index:()=>index,embedding});
  await expect(retry.execute(await claimTask(build.task_id))).rejects.toMatchObject({code:'KB_PLAN_CHANGED',retryable:false});
  expect(embedding).not.toHaveBeenCalled();
  expect(index.points.size).toBe(priorPoints);
  expect(await latest(id)).toMatchObject({published:false,status:'failed'});
  expect((await queries.query(scope,{query:'modeldelta',documentKey:id,mode:'keyword'})).results).toEqual([]);
 });
 it('RAG plan: re-embeds a reusable point when its stored input evidence has drifted',async()=>{
  const {scope,contentAsset}=await create('# Anchor\nphaseanchor\n\n# Edit\nphaseold'),id=contentAsset.contentAssetId;
  const prior=await runContentAsset(id);
  const {rows:[anchor]}=await root.query<{point_id:string}>(`UPDATE kb_content_asset_hybrid_chunks SET input_hash=$2
   WHERE build_id=$1 AND ordinal=0 RETURNING point_id`,[prior.id,createHash('sha256').update('wrong context').digest('hex')]);
  const oldPoints=await readAssetPoints(id,scope.userId);
  expect(oldPoints.map(point=>point.pointId)).toContain(anchor?.point_id);
  const body='# Anchor\nphaseanchor\n\n# Edit\nphasenew';
  const updated=await assets.updateContentAsset(scope,id,{parts:{raw:body}},contentAsset.etag,randomUUID());
  const embed=vi.fn((texts:string[])=>kbEmbedding(config,prior.snapshot).embed(texts));
  const worker=new ContentAssetIndexJobs(wp,workerConfig,{...deps,embedding:snapshot=>({...kbEmbedding(config,snapshot),embed})});
  await runContentAsset(id,worker);
  expect(embed.mock.calls.flatMap(([texts])=>texts.map(text=>text.trim())).sort()).toEqual(['# Anchor\nphaseanchor','# Edit\nphasenew']);
  expect((await readAssetPoints(id,scope.userId)).map(point=>point.pointId)).toContain(anchor?.point_id);
  await assertAssetConsistency(id,scope.userId,body,updated.parts.raw!.partRevisionId);
 });
 it.each([false,true])('RAG plan: records why a URL-only asset can publish without points (resume=%s)',async resume=>{
  const {scope,contentAsset}=await create('https://reference.test/document');
  const id=contentAsset.contentAssetId,index=mockKnowledgeIndex(),embedding=vi.fn(deps.embedding);
  if(resume)await root.query(`UPDATE kb_content_asset_hybrid_builds SET planned=true,status='indexing' WHERE source_id=$1`,[id]);
  await runContentAsset(id,new ContentAssetIndexJobs(wp,workerConfig,{...deps,index:()=>index,embedding}));
  expect(embedding).not.toHaveBeenCalled();
  expect(index.points.size).toBe(0);
  expect((await root.query(`SELECT planned,chunk_count,published,empty_plan_reason FROM kb_content_asset_hybrid_builds
   WHERE source_id=$1`,[id])).rows).toEqual([{planned:true,chunk_count:0,published:true,empty_plan_reason:'no_model_input'}]);
  expect(await kbSourceProgress(pool,config,{type:'content_asset',id,userId:scope.userId}))
   .toMatchObject({state:'empty_index',plannedPoints:0,committedReadyPoints:0});
 });
 it('RAG plan: a missing keyword chunk leaves text ingestion failed and invisible',async()=>{
  const {scope}=await fixture();
  const source=await new TextIngestionService(pool,config).create(scope,{source_type:'MANUAL_INPUT',raw_content:'keyword integrity evidence'},randomUUID());
  const {current_task_id:taskId}=(await root.query<{current_task_id:string}>(
   'SELECT current_task_id FROM text_ingestion_jobs WHERE id=$1',[source.id])).rows[0]!;
  const index=mockKnowledgeIndex().keyword;
  const upsert:KeywordIndex['upsert']=async(points,options)=>{
   await index.upsert(points,options);
   const removed=await root.query(`DELETE FROM kb_document_keyword_chunks WHERE build_id IN
    (SELECT id FROM kb_document_keyword_builds WHERE source_id=$1)`,[source.id]);
   expect(removed.rowCount).toBe(1);
  };
  const text=new TextIngestionJobs(wp,workerConfig,{...deps,index:()=>({...index,upsert})});
  const worker=createTestTaskEngine(wp, 120_000, { textIngestion: text });
  try{
   const attempt=await claimTask(taskId);
   await expect(worker.executeAndFollowHandoff(attempt)).rejects.toMatchObject({code:'KB_PLAN_INCOMPLETE',retryable:false});
   expect(await worker.fail(attempt,'KB_PLAN_INCOMPLETE',false)).toBe(true);
   expect((await root.query('SELECT ingest_status,error_msg FROM text_ingestion_jobs WHERE id=$1',[source.id])).rows)
    .toEqual([{ingest_status:'failed',error_msg:'KB_PLAN_INCOMPLETE'}]);
   expect((await root.query('SELECT published FROM kb_document_keyword_builds WHERE source_id=$1',[source.id])).rows)
    .toEqual([{published:false}]);
   expect((await queries.query(scope,{query:'keyword integrity',sourceType:'file',documentKey:source.id})).results).toEqual([]);
  }finally{await text.close();}
 });
 it.each(['automatic','manual'] as const)('RAG text retry: resumes with stable points when readback is unavailable (%s)',async retry=>{
  const {scope}=await fixture(), service=new TextIngestionService(pool,config);
  const body='recoverable keyword evidence',source=await service.create(scope,{source_type:'MANUAL_INPUT',raw_content:body},randomUUID());
  const currentTask=async()=> (await root.query<{current_task_id:string}>(
   'SELECT current_task_id FROM text_ingestion_jobs WHERE id=$1',[source.id])).rows[0]!.current_task_id;
  const index=mockKnowledgeIndex().keyword;
  const upsert=vi.fn<KeywordIndex['upsert']>()
   .mockImplementationOnce(async(points,options)=>{
    await index.upsert(points,options);
    throw Object.assign(new Error('TEST_WRITE_ACK_LOST'),{retryable:false});
   }).mockImplementation((points,options)=>index.upsert(points,options));
  const lookup=vi.fn(async()=>{throw new Error('TEST_READBACK_OFFLINE');});
  const text=new TextIngestionJobs(wp,workerConfig,{...deps,index:()=>({...index,upsert}),inspect:()=>({close:async()=>{},lookup})});
  const worker=createTestTaskEngine(wp, 120_000, { textIngestion: text });
  const reader=new RagQueryService(pool,config,{index:()=>index});
  try{
   const taskId=await currentTask(),initial=await claimTask(taskId);
   await expect(worker.executeAndFollowHandoff(initial)).rejects.toMatchObject({code:'KB_INDEX_PARTIAL_FAILURE',retryable:true});
   expect(await worker.fail(initial,'KB_INDEX_PARTIAL_FAILURE',retry==='automatic')).toBe(true);
   const expected=retry==='automatic'?{ingest_status:'pending',error_msg:null}:{ingest_status:'failed',error_msg:'KB_INDEX_PARTIAL_FAILURE'};
   expect((await service.get(scope,source.id)).data).toMatchObject(expected);
   expect((await service.list(scope)).items).toContainEqual(expect.objectContaining({id:source.id,...expected}));
   const query=()=>reader.query(scope,{query:'recoverable',sourceType:'file',documentKey:source.id});
   expect((await query()).results).toEqual([]);
   if(retry==='manual')await service.retry(scope,source.id,randomUUID());
   const resumed=await currentTask();
   if(retry==='automatic')await root.query("UPDATE tasks SET available_at=now()-interval '1 second' WHERE id=$1",[resumed]);
   else expect(resumed).not.toBe(taskId);
   await expect(worker.executeAndFollowHandoff(await claimTask(resumed))).resolves.toBe(true);
   expect(lookup).toHaveBeenCalledOnce();
   expect(upsert).toHaveBeenCalledTimes(2);
   const [original,replay]=upsert.mock.calls;
   expect(replay![0].map(point=>point.id)).toEqual(original![0].map(point=>point.id));
   expect((await service.get(scope,source.id)).data).toMatchObject({ingest_status:'success',error_msg:null});
   expect((await query()).results[0]).toMatchObject({documentKey:source.id,content:body});
  }finally{await Promise.all([reader.close(),text.close()]);}
 });
 it('RAG diff re-embeds an undone paragraph when the previous physical delete lost its acknowledgement',async()=>{
  const original='# Anchor\nanchoralpha\n\n# Edit\nobsoletebeta', edited='# Anchor\nanchoralpha\n\n# Edit\nnewgamma';
  const {scope,contentAsset}=await create(original), id=contentAsset.contentAssetId;
  const prior=await runContentAsset(id);
  const originalPoints=await readAssetPoints(id,scope.userId);
  const saved=await assets.updateContentAsset(scope,id,{parts:{raw:edited}},contentAsset.etag,randomUUID());
  const next=await latest(id);
  const attempt=await claimTask(next.task_id);
  let deleted:string[]=[];
  const flaky=new ContentAssetIndexJobs(wp,workerConfig,{...deps,index:snapshot=>{
   const index=requireIndexKind(factory(snapshot),'hybrid');
   return {...index,deletePoints:async(ids,options)=>{
    await index.deletePoints(ids,options);
    if(ids.length&&!deleted.length){deleted=[...ids];throw new Error('TEST_DELETE_ACK_LOST');}
   }};
  }});
  await expect(flaky.execute(attempt)).rejects.toThrow('TEST_DELETE_ACK_LOST');
  expect(await engine.fail(attempt,'TEST_DELETE_ACK_LOST',true)).toBe(true);
  expect(deleted).toHaveLength(1);
  expect(originalPoints.map(point=>point.pointId)).toContain(deleted[0]);
  expect((await readAssetPoints(id,scope.userId)).map(point=>point.pointId)).not.toContain(deleted[0]);
  expect((await root.query('SELECT cleanup_status FROM kb_content_asset_hybrid_builds WHERE id=$1',[prior.id])).rows[0]?.cleanup_status).toBe('pending');
  const undone=await assets.updateContentAsset(scope,id,{parts:{raw:original}},saved.etag,randomUUID());
  const embed=vi.fn(async(texts:string[])=>kbEmbedding(config,next.snapshot).embed(texts));
  await runContentAsset(id,new ContentAssetIndexJobs(wp,workerConfig,{...deps,embedding:snapshot=>({...kbEmbedding(config,snapshot),model:snapshot.embedding!.model,dimensions:1024,embed})}));
  expect(embed.mock.calls.flatMap(([texts])=>texts)).toEqual(['# Edit\nobsoletebeta']);
  await assertAssetConsistency(id,scope.userId,original,undone.parts.raw!.partRevisionId);
  const retry=await claimTask(next.task_id);
  await expect(jobs.execute(retry)).rejects.toMatchObject({code:'KB_SOURCE_SUPERSEDED'});
  expect(await engine.fail(retry,'KB_SOURCE_SUPERSEDED',false)).toBe(true);
 },30_000);
 it('RAG diff preserves ready points of the current retry when a clear-body cleanup arrives late',async()=>{
  const {scope,contentAsset}=await create('# Anchor\nanchoralpha\n\n# Edit\nobsoletebeta'), id=contentAsset.contentAssetId;
  const first=await runContentAsset(id);
  const oldRows=(await root.query<{point_id:string}>('SELECT point_id FROM kb_content_asset_hybrid_chunks WHERE build_id=$1 ORDER BY ordinal',[first.id])).rows;
  const blank=await assets.updateContentAsset(scope,id,{parts:{raw:''}},contentAsset.etag,randomUUID());
  const edited='# Anchor\nanchoralpha\n\n# Edit\nnewgamma';
  const saved=await assets.updateContentAsset(scope,id,{parts:{raw:edited}},blank.etag,randomUUID());
  const next=await latest(id), attempt=await claimTask(next.task_id);
  const embed=vi.fn(async(texts:string[])=>kbEmbedding(config,next.snapshot).embed(texts))
   .mockRejectedValueOnce(Object.assign(new Error('TEST_EMBED_RETRY'),{retryable:true}));
  const indexer=new ContentAssetIndexJobs(wp,workerConfig,{...deps,embedding:snapshot=>({...kbEmbedding(config,snapshot),model:snapshot.embedding!.model,dimensions:1024,embed})});
  await expect(indexer.execute(attempt)).rejects.toMatchObject({code:'KB_INDEX_PARTIAL_FAILURE',retryable:true});
  expect(await engine.fail(attempt,'KB_INDEX_PARTIAL_FAILURE',true)).toBe(true);
  expect((await root.query('SELECT state FROM tasks WHERE id=$1',[next.task_id])).rows[0]?.state).toBe('retry_scheduled');
  expect((await root.query('SELECT status,planned,published FROM kb_content_asset_hybrid_builds WHERE id=$1',[next.id])).rows[0])
   .toEqual({status:'failed',planned:true,published:false});
  await runAssetCleanup(scope.userId);
  expect((await readAssetPoints(id,scope.userId)).map(point=>point.pointId)).toEqual([oldRows[0]!.point_id]);
  await runBuild(next,indexer);
  expect(embed.mock.calls.flatMap(([texts])=>texts)).toEqual(['# Edit\nnewgamma','# Edit\nnewgamma']);
  await assertAssetConsistency(id,scope.userId,edited,saved.parts.raw!.partRevisionId);
  const final=await assets.updateContentAsset(scope,id,{parts:{raw:'# Edit\nnewgamma'}},saved.etag,randomUUID());
  await runContentAsset(id,indexer);
  expect(embed).toHaveBeenCalledTimes(2);
  await assertAssetConsistency(id,scope.userId,'# Edit\nnewgamma',final.parts.raw!.partRevisionId);
 },30_000);
 it('RAG diff indexes and quotes the body under a long Markdown heading',async()=>{
  const heading='标题'.repeat(1500), sentence='海棠计划每周四提交。';
  const body=`# ${heading}\n\n${sentence}`;
  const {scope,contentAsset}=await create(body), id=contentAsset.contentAssetId;
  await runContentAsset(id);
  const revision=contentAsset.parts.raw!.partRevisionId;
  await assertAssetConsistency(id,scope.userId,body,revision);
  const {results}=await queries.query(scope,{query:'海棠计划',mode:'keyword',documentKey:id});
  const hit=results.find(result=>String(result.content).includes(sentence));
  expect(hit).toMatchObject({partRevisionId:revision,content:expect.stringContaining(sentence)});
  expect(body.slice(Number(hit!.sourceStart),Number(hit!.sourceEnd))).toBe(hit!.content);
 },30_000);
 it('RAG diff matches a fresh split after a seeded sequence of edits',async()=>{
  const seed=1207;
  const initial='开头\n\n保留段落 😀\n\n结尾';
  const {scope,contentAsset}=await create(initial),id=contentAsset.contentAssetId;
  let body=initial, current=contentAsset;
  await runContentAsset(id);
  for(const edit of generateDiffEdits(seed,12)){
   try{
    if(edit.content!==body){
     current=await assets.updateContentAsset(scope,id,{parts:{raw:edit.content}},current.etag,randomUUID());
     body=edit.content;
     if(body.trim())await runContentAsset(id);
     else await runAssetCleanup(scope.userId);
    }
    await assertAssetConsistency(id,scope.userId,body,current.parts.raw!.partRevisionId);
   }catch(error){throw new Error(`seed=${seed} step=${edit.step} operation=${edit.operation}`,{cause:error});}
  }
 },60_000);
 it('retries partial batches by stable point ID and never exposes building rows',async()=>{
  const f=await create('# first\n'+('first 字。'.repeat(90))+'\n\n# second\n'+('second 字。'.repeat(90)));const b=await latest(f.contentAsset.contentAssetId);const a=await engine.claim(b.task_id,randomUUID());
  const real=requireIndexKind(factory(b.snapshot),'hybrid');let writes=0;
  const flaky=new KnowledgeIndexJobs(wp,workerConfig,{...deps,index:()=>({...real,ensureReady:()=>real.ensureReady(),search:(...args)=>real.search(...args),searchKeyword:(...args)=>real.searchKeyword(...args),hybridSearch:(...args)=>real.hybridSearch(...args),deletePoints:ids=>real.deletePoints(ids),close:async()=>{},upsert:async(rows:readonly import('../../src/lib/search-index/types.js').VectorPoint[])=>{writes++;if(writes===2)throw Object.assign(new Error('batch failed'),{retryable:false});await real.upsert(rows);}})});
  try{await expect(flaky.executeBuild(b.id,a!,'content_asset')).rejects.toThrow();expect((await queries.query(f.scope,{query:'first',mode:'keyword',documentKey:f.contentAsset.contentAssetId})).results).toEqual([]);await jobs.execute(a!);expect((await queries.query(f.scope,{query:'first',mode:'keyword',documentKey:f.contentAsset.contentAssetId})).results.length).toBeGreaterThan(0);}finally{await real.close();}
 });
 it('recalls owned chunks by asset kind and both timestamps, and refreshes metadata without re-embedding',async()=>{
  const f=await fixture(false),other=await fixture(false);
  const body='chronosearch exact body';
  const make=(owner:typeof f,assetKind:'audio'|'image')=>assets.createContentAsset(owner.scope,{sourceKind:'home_upload',title:assetKind,assetKind,parts:{raw:body}},randomUUID());
  const audio=await make(f,'audio'),image=await make(f,'image'),foreign=await make(other,'audio');
  const day1='2026-01-01T00:00:00.000Z',day2='2026-02-01T00:00:00.000Z';
  await root.query('UPDATE content_assets SET created_at=$1,updated_at=$2 WHERE content_asset_id=ANY($3::uuid[])',
   [day1,day2,[audio.contentAssetId,image.contentAssetId,foreign.contentAssetId]]);
  const build=await runContentAsset(audio.contentAssetId);await runContentAsset(image.contentAssetId);await runContentAsset(foreign.contentAssetId);
  const query=(filters:NonNullable<import('../../src/modules/rag/query-service.js').RagQueryInput['filters']>,mode:'keyword'|'dense'|'hybrid'='keyword')=>
   queries.query(f.scope,{query:'chronosearch',mode,filters});
  for(const mode of ['keyword','dense','hybrid'] as const){
   const result=await query({assetKinds:['audio'],from:day1,to:day1,timeField:'created_at'},mode);
   expect(result.results).toHaveLength(1);
   const chunk=(await root.query('SELECT point_id FROM kb_content_asset_hybrid_chunks WHERE build_id=$1',[build.id])).rows[0]!.point_id;
   expect(result.results[0]).toMatchObject({chunkId:chunk,documentKey:audio.contentAssetId,content:body});
  }
  expect((await query({assetKinds:['audio'],from:day1,to:day1})).results).toEqual([]);
  expect((await query({assetKinds:['audio'],from:day2,to:day2})).results).toHaveLength(1);
  const calls=embeddings.mock.calls.length;
  await assets.updateContentAsset(f.scope,audio.contentAssetId,{title:'new title'},audio.etag,randomUUID());
  const updated=(await root.query('SELECT updated_at FROM content_assets WHERE content_asset_id=$1',[audio.contentAssetId])).rows[0]!.updated_at.toISOString();
  expect((await query({assetKinds:['audio'],from:updated,to:updated})).results).toHaveLength(1);
  const refresh=(await root.query(`SELECT t.id FROM tasks t JOIN task_inputs i ON i.id=t.input_id
   WHERE t.user_id=$1 AND i.body=$2`,[f.scope.userId,JSON.stringify({refreshAssetId:audio.contentAssetId})])).rows[0]!;
  const attempt=await engine.claim(refresh.id,randomUUID());const result=await jobs.execute(attempt!);
  expect(await engine.finish(attempt!,result.digest,result.bytes)).toBe(true);
  expect(embeddings.mock.calls).toHaveLength(calls);
  expect((await query({assetKinds:['audio'],from:updated,to:updated})).results).toHaveLength(1);
  expect((await query({assetKinds:['audio'],from:day2,to:day2})).results).toEqual([]);
 });
 it('filters saved link kinds and refreshes migrated link metadata without re-embedding',async()=>{
  const f=await fixture(false),raw='linkclassification fixture body';
  const legacy=await assets.createContentAsset(f.scope,{title:'Older link',assetKind:'creative',sourceKind:'home_upload',parts:{raw}},randomUUID());
  const current=await assets.createContentAsset(f.scope,{sourceKind:'home_upload',title:'New link',assetKind:'link',parts:{raw}},randomUUID());
  await runContentAsset(legacy.contentAssetId);await runContentAsset(current.contentAssetId);
  const matches=async(assetKinds:('link'|'creative')[])=>{
   const result=await queries.query(f.scope,{query:'linkclassification',mode:'keyword',filters:{assetKinds}});
   return result.results.map(hit=>hit.documentKey).sort();
  };
  expect(await matches(['link'])).toEqual([current.contentAssetId]);
  expect(await matches(['creative'])).toEqual([legacy.contentAssetId]);

  await root.query("UPDATE content_assets SET asset_kind='link' WHERE content_asset_id=$1",[legacy.contentAssetId]);
  expect(await matches(['creative'])).toEqual([]);
  expect(await refreshLinkAssetIndexPage(root,config,{apply:false})).toMatchObject({mode:'read-only',enqueued:0});
  const before=embeddings.mock.calls.length;
  await Promise.all([refreshLinkAssetIndexPage(root,config,{apply:true}),refreshLinkAssetIndexPage(root,config,{apply:true})]);
  const tasks=(await root.query<{id:string}>(`SELECT task.id FROM tasks task
   JOIN task_inputs input ON input.id=task.input_id WHERE task.user_id=$1 AND input.body=ANY($2::text[])`,
  [f.scope.userId,[legacy,current].map(asset=>JSON.stringify({refreshAssetId:asset.contentAssetId}))])).rows;
  expect(tasks).toHaveLength(2);
  for(const task of tasks){
   const attempt=await engine.claim(task.id,randomUUID());expect(attempt).toBeTruthy();
   const result=await jobs.execute(attempt!);expect(await engine.finish(attempt!,result.digest,result.bytes)).toBe(true);
  }
  expect((await refreshLinkAssetIndexPage(root,config,{apply:true})).enqueued).toBe(0);
  expect(embeddings.mock.calls).toHaveLength(before);
  await vi.waitFor(async()=>expect(await matches(['link'])).toEqual([current.contentAssetId,legacy.contentAssetId].sort()),{timeout:5000});
 });
 it('RAG audit: delayed cleanup preserves a shared point across different configuration hashes on one target',async()=>{
  const {scope,contentAsset}=await create('retentionneedle current evidence'),id=contentAsset.contentAssetId;
  const build=await runContentAsset(id),retired=randomUUID(),hash='c'.repeat(64);
  await root.query(`INSERT INTO kb_content_asset_hybrid_builds(id,source_type,source_id,source_revision,user_id,task_id,
   content_hash,config_hash,snapshot,status,planned,chunk_count)
   SELECT $2,source_type,source_id,source_revision,user_id,task_id,content_hash,$3,
    jsonb_set(snapshot,'{configHash}',to_jsonb($3::text)),'superseded',true,chunk_count
   FROM kb_content_asset_hybrid_builds WHERE id=$1`,[build.id,retired,hash]);
  await root.query(`INSERT INTO kb_content_asset_hybrid_chunks(build_id,ordinal,point_id,source_start,source_end,core_start,
   core_end,section_id,input_hash,token_count,content_hash,char_count,index_status)
   SELECT $2,ordinal,point_id,source_start,source_end,core_start,core_end,section_id,input_hash,token_count,content_hash,char_count,index_status
   FROM kb_content_asset_hybrid_chunks WHERE build_id=$1`,[build.id,retired]);
  await transaction(pool,tx=>indexing.scheduleCleanup(tx,scope,id));
  await runAssetCleanup(scope.userId);
  expect((await queries.query(scope,{query:'retentionneedle',documentKey:id,mode:'keyword'})).results[0]?.documentKey).toBe(id);
  expect((await root.query('SELECT cleanup_status FROM kb_content_asset_hybrid_builds WHERE id=$1',[retired])).rows[0]?.cleanup_status).toBe('ready');
 });
 it('RAG audit: pages independent evidence and protects a recoverable point',async()=>{
  const {scope}=await fixture(false);
  const settings={...config,kb:{...config.kb,contentAssetCollection:'audit_'+randomUUID().replaceAll('-','')}};
  const repo=new ContentAssetService(pool,settings.appTokenSecret!,settings),index=mockKnowledgeIndex();
  const worker=new ContentAssetIndexJobs(wp,{...workerConfig,kb:settings.kb},{...deps,index:()=>index});
  const save=(raw:string)=>repo.createContentAsset(scope,{sourceKind:'home_upload',title:'Audit fixture',parts:{raw}},randomUUID());
  const missing=await save('audit missing'),wrong=await save('audit wrong'),pending=await save('audit in flight');
  const first=await runContentAsset(missing.contentAssetId,worker),other=await runContentAsset(wrong.contentAssetId,worker);
  const unowned=await latest(pending.contentAssetId),retired=randomUUID();
  const point=(buildId:string)=>root.query<{point_id:string}>('SELECT point_id FROM kb_content_asset_hybrid_chunks WHERE build_id=$1',[buildId]).then(r=>r.rows[0]!.point_id);
  await root.query(`INSERT INTO kb_content_asset_hybrid_builds(id,source_type,source_id,source_revision,user_id,task_id,
   content_hash,config_hash,snapshot,status,updated_at)
   SELECT $2,source_type,source_id,$4,user_id,$3,content_hash,config_hash,snapshot,'superseded',now()-interval '2 hours'
   FROM kb_content_asset_hybrid_builds WHERE id=$1`,[first.id,retired,randomUUID(),randomUUID()]);
  const copy=(buildId:string,pointId:string)=>root.query(`INSERT INTO kb_content_asset_hybrid_chunks(build_id,ordinal,point_id,source_start,
   source_end,core_start,core_end,input_hash,token_count,content_hash,char_count,index_status)
   SELECT $2,ordinal,$3,source_start,source_end,core_start,core_end,input_hash,token_count,content_hash,char_count,'ready'
   FROM kb_content_asset_hybrid_chunks WHERE build_id=$1`,[first.id,buildId,pointId]);
  await copy(unowned.id,'protected-fixture');await copy(retired,'retired-fixture');
  const wrongId=await point(other.id),missingId=await point(first.id);
  const rows:ExternalPoint[]=[{chunk_id:wrongId,source_id:wrong.contentAssetId,user_id:randomUUID()},
   ...['protected-fixture','retired-fixture','untracked-fixture'].map(chunk_id=>({chunk_id}))];
  rows.sort((a,b)=>String(a.chunk_id).localeCompare(String(b.chunk_id)));
  const inspect={
   lookup:async(ids:readonly string[])=>rows.filter(row=>ids.includes(String(row.chunk_id))),
   page:async(after:string|undefined,limit:number)=>rows.filter(row=>!after||String(row.chunk_id)>after).slice(0,limit),
  };
  try{
   const findings=[];
   let next:AuditCursor|undefined;
   for(let round=0;round<8;round++){
    const page=await auditKbPage(pool,'content_asset',first.snapshot,inspect,next,1);
    findings.push(...page.findings);
    next=page.next??undefined;
    if(!next)break;
   }
   expect(next).toBeUndefined();
   expect(findings).toEqual(expect.arrayContaining([
    expect.objectContaining({pointId:missingId,reason:'missing',buildId:first.id}),
    expect.objectContaining({pointId:wrongId,reason:'metadata',fields:expect.arrayContaining(['user_id'])}),
    {pointId:'protected-fixture',reason:'protected'},{pointId:'retired-fixture',reason:'retired'},{pointId:'untracked-fixture',reason:'untracked'},
   ]));
   expect(findings).toHaveLength(5);
   const selector={type:'content_asset' as const,id:pending.contentAssetId,userId:scope.userId};
   expect(await kbSourceProgress(pool,settings,selector)).toMatchObject({state:'awaiting_index',taskState:'queued',waitingSeconds:expect.any(Number)});
   expect(await kbTaskBacklog(pool)).toContainEqual(expect.objectContaining({kind:'kb.content-asset-index',state:'queued',oldestAgeSeconds:expect.any(Number)}));
   await root.query('UPDATE kb_content_asset_hybrid_builds SET task_id=$2 WHERE id=$1',[unowned.id,randomUUID()]);
   expect(await kbSourceProgress(pool,settings,selector)).toMatchObject({state:'stranded',taskState:null});
   await root.query("UPDATE content_asset_parts SET content_markdown='damaged' WHERE content_asset_id=$1 AND part='raw'",[wrong.contentAssetId]);
   const damaged={...selector,id:wrong.contentAssetId};
   expect(await kbSourceProgress(pool,settings,damaged,{verifyBody:true})).toMatchObject({canonical:'damaged'});
   await expect(repairKbSource(pool,settings,damaged,{buildId:other.id,revision:other.source_revision},{inspect,apply:true,index:()=>index}))
    .rejects.toThrow('KB_BODY_CHANGED');
  }finally{await worker.close();}
 });
 it('RAG audit: resumes a committed batch after a lost acknowledgement without embedding it again',async()=>{
  const f=await create('ackneedle retained evidence'),build=await latest(f.contentAsset.contentAssetId);
  const memory=mockKnowledgeIndex(),model=kbEmbedding(config,build.snapshot),embed=vi.fn(async(texts:string[])=>model.embed(texts));
  let dropped=false;
  const writer=new ContentAssetIndexJobs(wp,workerConfig,{
   embedding:()=>({...model,model:build.snapshot.embedding!.model,dimensions:1024,embed}),
   index:()=>({...memory,upsert:async (...args:Parameters<HybridIndex['upsert']>)=>{
    await memory.upsert(...args);
    if(!dropped){dropped=true;throw new Error('TEST_INDEX_ACK_LOST');}
   }}),
   inspect:()=>({close:async()=>{},lookup:async ids=>ids.flatMap(id=>{
    const row=memory.points.get(id);
    return row?[{chunk_id:id,user_id:row.userId,source_id:row.sourceId,build_id:row.assetMetadata?.buildId}]:[];
   })}),
  });
  try{
   const attempt=await claimTask(build.task_id);
   await expect(writer.execute(attempt)).rejects.toMatchObject({code:'KB_INDEX_PARTIAL_FAILURE'});
   expect(await engine.fail(attempt,'KB_INDEX_PARTIAL_FAILURE',true)).toBe(true);
   await root.query("UPDATE tasks SET available_at=now()-interval '1 second' WHERE id=$1",[build.task_id]);
   await runBuild(build,writer);
   expect(embed).toHaveBeenCalledTimes(1);
   expect((await root.query('SELECT published,status FROM kb_content_asset_hybrid_builds WHERE id=$1',[build.id])).rows[0]).toEqual({published:true,status:'ready'});
  }finally{await writer.close();}
 });
 it('RAG audit: replays the same protected IDs after a lost delete acknowledgement without a Milvus read',async()=>{
  const {scope,contentAsset}=await create('cleanupneedle retired evidence'),id=contentAsset.contentAssetId;
  const memory=mockKnowledgeIndex();
  const deletePoints=vi.fn((ids:readonly string[])=>memory.deletePoints(ids)).mockImplementationOnce(async ids=>{
   await memory.deletePoints(ids);throw new Error('TEST_DELETE_ACK_LOST');
  });
  const worker=new ContentAssetIndexJobs(wp,workerConfig,{...deps,
   index:()=>({...memory,deletePoints}),
   inspect:()=>{throw new Error('UNEXPECTED_CLEANUP_READ');},
  });
  try{
   const build=await runContentAsset(id,worker);
   await assets.deleteContentAsset(scope,id,contentAsset.etag,randomUUID());
   const {id:taskId}=(await root.query<{id:string}>(
    "SELECT id FROM tasks WHERE user_id=$1 AND kind='kb.content-asset-cleanup' AND state='queued'",[scope.userId])).rows[0]!;
   const attempt=await claimTask(taskId);
   await expect(worker.executeCleanup(attempt)).rejects.toThrow('TEST_DELETE_ACK_LOST');
   expect(memory.points.size).toBe(0);
   expect(await engine.fail(attempt,'TEST_DELETE_ACK_LOST',true)).toBe(true);
   await root.query("UPDATE tasks SET available_at=now()-interval '1 second' WHERE id=$1",[taskId]);
   const retry=await claimTask(taskId),result=await worker.executeCleanup(retry);
   expect(await engine.finish(retry,result.digest,result.bytes)).toBe(true);
   expect(deletePoints).toHaveBeenCalledTimes(2);
   expect(deletePoints.mock.calls[1]![0]).toEqual(deletePoints.mock.calls[0]![0]);
   expect((await root.query('SELECT cleanup_status FROM kb_content_asset_hybrid_builds WHERE id=$1',[build.id])).rows[0]?.cleanup_status).toBe('ready');
  }finally{await worker.close();}
 });
 it.skipIf(process.env.TEST_MILVUS_MODE!=='local')('RAG audit: real Milvus pages points and restores a scoped publication idempotently',async()=>{
  const {scope}=await fixture(false);
  const settings={...config,kb:{...config.kb,contentAssetCollection:'audit_real_'+randomUUID().replaceAll('-','')}};
  const repo=new ContentAssetService(pool,settings.appTokenSecret!,settings);
  const worker=new ContentAssetIndexJobs(wp,{...workerConfig,kb:settings.kb},deps);
  const content=await repo.createContentAsset(scope,{sourceKind:'home_upload',title:'repair',parts:{raw:'repairneedle canonical evidence'}},randomUUID());
  const neighbor=await repo.createContentAsset(scope,{sourceKind:'home_upload',title:'neighbor',parts:{raw:'other canonical evidence'}},randomUUID());
  const build=await runContentAsset(content.contentAssetId,worker);
  await runContentAsset(neighbor.contentAssetId,worker);
  const inspect=createMilvusInspection(config.milvus,build.snapshot),index=requireIndexKind(factory(build.snapshot),'hybrid');
  const source={type:'content_asset' as const,id:content.contentAssetId,userId:scope.userId};
  const selection={buildId:build.id,revision:build.source_revision};
  const pointId=(await root.query<{point_id:string}>('SELECT point_id FROM kb_content_asset_hybrid_chunks WHERE build_id=$1',[build.id])).rows[0]!.point_id;
  const model=kbEmbedding(config,build.snapshot),embed=vi.fn(async (texts:string[])=>model.embed(texts));
  const embedding=()=>({...model,model:build.snapshot.embedding!.model,dimensions:1024,embed});
  const query=new RagQueryService(pool,settings,{index:factory});
  try{
   const page=await auditKbPage(pool,'content_asset',build.snapshot,inspect,{},1);
   expect(page).toMatchObject({expected:1,observed:1,findings:[]});
   expect(page.next).toBeTruthy();
   expect(await auditKbPage(pool,'content_asset',build.snapshot,inspect,page.next!,1)).toMatchObject({expected:1,observed:1,findings:[],next:null});
   await index.deletePoints([pointId]);
   expect((await auditKbPage(pool,'content_asset',build.snapshot,inspect)).findings).toEqual([{reason:'missing',pointId,buildId:build.id}]);
   expect(await repairKbSource(pool,settings,source,selection,{inspect,index:factory})).toMatchObject({detected:1,remaining:1,rewritten:0});
   expect(embed).not.toHaveBeenCalled();
   await expect(repairKbSource(pool,settings,source,{...selection,revision:randomUUID()},{inspect,index:factory,embedding,apply:true}))
    .rejects.toMatchObject({code:'KB_REPAIR_PUBLICATION_CHANGED'});
   await expect(repairKbSource(pool,settings,source,selection,{inspect,apply:true,embedding,index:snapshot=>{
    const real=requireIndexKind(factory(snapshot),'hybrid');
    return {...real,upsert:async (...args:Parameters<HybridIndex['upsert']>)=>{await real.upsert(...args);throw new Error('TEST_REPAIR_ACK_LOST');}};
   }})).rejects.toThrow('KB_REPAIR_WRITE_INCOMPLETE');
   expect(await repairKbSource(pool,settings,source,selection,{inspect,index:factory,embedding,apply:true}))
    .toMatchObject({detected:0,rewritten:0,remaining:0,indexState:'verified'});
   const [restored]=await inspect.lookup([pointId]);
   await index.updateAssetMetadata!([pointId],{assetKind:'image',createdAt:Number(restored?.created_at),updatedAt:Number(restored?.updated_at),buildId:build.id});
   expect((await auditKbPage(pool,'content_asset',build.snapshot,inspect)).findings).toEqual([{reason:'metadata',pointId,buildId:build.id,fields:['asset_kind']}]);
   const repairLookup=vi.spyOn(inspect,'lookup');
   expect(await repairKbSource(pool,settings,source,selection,{inspect,index:factory,embedding,apply:true})).toMatchObject({detected:1,rewritten:0,metadataOnly:1,remaining:0});
   expect(repairLookup.mock.calls).toEqual([[[pointId]],[[pointId]]]);
   expect(embed).toHaveBeenCalledTimes(1);
   expect((await auditKbPage(pool,'content_asset',build.snapshot,inspect)).findings).toEqual([]);
   expect((await query.query(scope,{query:'repairneedle',mode:'keyword',documentKey:content.contentAssetId})).results[0]).toMatchObject({documentKey:source.id,content:'repairneedle canonical evidence'});
  }finally{await Promise.all([query.close(),index.close(),inspect.close(),worker.close()]);}
 },30_000);
 it.skipIf(process.env.TEST_MILVUS_MODE!=='local').each(['bm25','sparse-v1'] as const)(
  'RAG audit: restores a document in the %s layout from its saved canonical source',async indexLayout=>{
   const {scope,workspaceId}=await fixture();
   const settings={...config,kb:{...config.kb,indexLayout,documentCollection:'audit_doc_'+randomUUID().replaceAll('-','')}};
   const service=new TextIngestionService(pool,settings);
   const workload=new TextIngestionJobs(wp,{...workerConfig,kb:settings.kb},{index:factory});
   const document=await service.create(scope,{source_type:'MANUAL_INPUT',raw_content:'docaudit retained canonical text'},randomUUID());
   const task=(await root.query<{current_task_id:string}>('SELECT current_task_id FROM text_ingestion_jobs WHERE id=$1',[document.id])).rows[0]!;
   try{
    const attempt=await claimTask(task.current_task_id),result=await workload.execute(attempt);
    if(typeof result==='boolean')throw new Error('EXPECTED_TASK_COMPLETION');
    expect(await engine.finish(attempt,result.digest,result.bytes,result.apply)).toBe(true);
    const build=(await root.query<KbBuild>('SELECT * FROM kb_document_keyword_builds WHERE source_id=$1',[document.id])).rows[0]!;
    const index=requireIndexKind(factory(build.snapshot),'keyword'),inspect=createMilvusInspection(config.milvus,build.snapshot);
    const selector={type:'text' as const,id:document.id,userId:scope.userId,workspaceId};
    const selection={buildId:build.id,revision:build.source_revision};
    const embedding=vi.fn(()=>{throw new Error('TEST_KEYWORD_EMBEDDING');});
    const query=new RagQueryService(pool,settings,{index:factory});
    try{
     const id=(await root.query<{point_id:string}>('SELECT point_id FROM kb_document_keyword_chunks WHERE build_id=$1',[build.id])).rows[0]!.point_id;
     expect((await auditKbPage(pool,'file',build.snapshot,inspect)).findings).toEqual([]);
     await index.deletePoints([id]);
     expect((await auditKbPage(pool,'file',build.snapshot,inspect)).findings).toEqual([{reason:'missing',pointId:id,buildId:build.id}]);
     const newWriter=vi.fn(factory);
     const whenPublicationChanges={...inspect,lookup:async(ids:readonly string[])=>{
      await root.query("UPDATE text_ingestion_jobs SET ingest_status='failed' WHERE id=$1",[document.id]);
      return inspect.lookup(ids);
     }};
     await expect(repairKbSource(pool,settings,selector,selection,{inspect:whenPublicationChanges,index:newWriter,apply:true}))
      .rejects.toMatchObject({code:'KB_REPAIR_PUBLICATION_CHANGED'});
     expect(newWriter).not.toHaveBeenCalled();
     await root.query("UPDATE text_ingestion_jobs SET ingest_status='success' WHERE id=$1",[document.id]);
     expect(await repairKbSource(pool,settings,selector,selection,{inspect,index:factory,embedding,apply:true}))
      .toMatchObject({rewritten:1,remaining:0});
     expect(embedding).not.toHaveBeenCalled();
     expect((await auditKbPage(pool,'file',build.snapshot,inspect)).findings).toEqual([]);
     expect((await query.query(scope,{query:'docaudit',sourceType:'file'})).results[0]).toMatchObject({documentKey:document.id,sourceType:'text'});
     expect(await kbSourceProgress(pool,settings,selector,{verifyBody:true})).toMatchObject({state:'published',canonical:'valid'});
     await root.query("UPDATE workspaces SET state='disabled' WHERE id=$1",[workspaceId]);
     expect(await kbSourceProgress(pool,settings,selector)).toMatchObject({state:'revoked'});
    }finally{await Promise.all([query.close(),index.close(),inspect.close()]);}
   }finally{await workload.close();}
  },30_000);
 it('deletion filters in-flight and future hits and cleanup protects no deleted points',async()=>{
  const f=await create();await runContentAsset(f.contentAsset.contentAssetId);await assets.deleteContentAsset(f.scope,f.contentAsset.contentAssetId,f.contentAsset.etag,randomUUID());
  expect((await queries.query(f.scope,{query:'MVCC',documentKey:f.contentAsset.contentAssetId})).results).toEqual([]);
  const task=(await root.query("SELECT * FROM tasks WHERE user_id=$1 AND kind='kb.content-asset-cleanup' ORDER BY created_at DESC LIMIT 1",[f.scope.userId])).rows[0];
  const a=await engine.claim(task.id,randomUUID());await jobs.executeCleanup(a!);
  expect((await root.query('SELECT count(*)::int n FROM kb_content_asset_hybrid_builds WHERE source_id=$1 AND published',[f.contentAsset.contentAssetId])).rows[0].n).toBe(0);
 });
 it('recalls an older document beyond 200 sources in one workspace-scoped search',async()=>{
  const f=await fixture(),snapshot=snapshotForSource(config,'file','markdown'),index=mockKnowledgeIndex().keyword;
  const entries=Array.from({length:205},(_,n)=>({id:randomUUID(),build:randomUUID(),task:randomUUID(),content:n===0?'oldestneedle':'filler '+n,point:randomUUID(),ordinal:n}));
  const body=JSON.stringify(entries);
  // Seed canonical published sources in isolated PG; recall remains an explicit
  // in-memory double so no model or shared vector service is called.
  await root.query(`INSERT INTO text_ingestion_jobs(id,source_type,raw_content,ingest_status,created_by,workspace_id,current_task_id,content_hash)
   SELECT id,'MANUAL_INPUT',content,'success',$1,$2,task,encode(sha256(convert_to(content,'UTF8')),'hex')
   FROM jsonb_to_recordset($3::jsonb) AS r(id uuid,task uuid,content text)`,[f.scope.userId,f.workspaceId,body]);
  await root.query(`INSERT INTO kb_document_keyword_builds(id,source_type,source_id,source_revision,user_id,workspace_id,task_id,content_hash,config_hash,snapshot,status,published,planned,chunk_count,created_at)
   SELECT build,'text',id,encode(sha256(convert_to(content,'UTF8')),'hex'),$1,$2,task,encode(sha256(convert_to(content,'UTF8')),'hex'),$4,$5::jsonb,'ready',true,true,3,
    '2026-01-01 00:00:00+00'::timestamptz+ordinal*interval '1 microsecond'
   FROM jsonb_to_recordset($3::jsonb) AS r(id uuid,build uuid,task uuid,content text,ordinal integer)`,[f.scope.userId,f.workspaceId,body,snapshot.configHash,JSON.stringify(snapshot)]);
  await root.query(`INSERT INTO kb_document_keyword_chunks(build_id,ordinal,point_id,source_start,source_end,content_hash,char_count,index_status)
   SELECT build,n,point||'-'||n,0,length(content),encode(sha256(convert_to(content,'UTF8')),'hex'),length(content),'ready'
   FROM jsonb_to_recordset($1::jsonb) AS r(build uuid,point text,content text) CROSS JOIN generate_series(0,2) n`,[body]);
  await index.upsert(entries.flatMap(e=>Array.from({length:3},(_,n)=>({id:e.point+'-'+n,sourceId:e.id,sourceType:'text',userId:f.scope.userId,workspaceId:f.workspaceId,content:e.content}))));
  const recall=vi.spyOn(index,'searchKeyword'),q=new RagQueryService(pool,config,{index:()=>index});
  try{
   const result=await q.query(f.scope,{query:'oldestneedle',sourceType:'file',topK:3});
   expect(result.results).toHaveLength(3);expect(result.results.every(r=>r.documentKey===entries[0]!.id&&r.sourceType==='text')).toBe(true);
   expect(recall).toHaveBeenCalledExactlyOnceWith('oldestneedle',{
    scope:{userId:f.scope.userId,workspaceIds:[f.workspaceId]},filter:{sourceTypes:['file','text']},
    limit:Math.max(3,config.milvus.bm25Candidates),signal:expect.any(AbortSignal),
   });
   const other=await fixture();expect((await q.query(other.scope,{query:'oldestneedle',sourceType:'file'})).results).toEqual([]);
   await root.query("UPDATE kb_document_keyword_builds SET published=false,status='superseded' WHERE id=$1",[entries[0]!.build]);
   expect((await q.query(f.scope,{query:'oldestneedle',sourceType:'file'})).results).toEqual([]);
  }finally{await q.close();}
 });
 it('looks up one candidate batch and skips retired, wrong-target, foreign and newly disabled document hits',async()=>{
  const owner=await fixture(),other=await fixture(),secondWorkspace=randomUUID();
  await root.query("INSERT INTO workspaces(id,user_id,display_name,is_default,bootstrap_receipt_id) VALUES($1,$2,'Second',false,$3)",
   [secondWorkspace,owner.scope.userId,randomUUID()]);
  const settings={...config,kb:{...config.kb,indexLayout:'bm25' as const},milvus:{...config.milvus,bm25Candidates:6}};
  const index=mockKnowledgeIndex().keyword;
  const worker=new TextIngestionJobs(wp,settings,{index:()=>index});
  const service=new TextIngestionService(pool,settings);
  const hitKinds=['retired','wrong-target','foreign','disabled','editing','valid'] as const;
  try{
   const hits:RecallHit[]=[];
   for(const [rank,kind] of hitKinds.entries()){
    const content='sharedneedle '+kind, f=kind==='foreign'?other:owner;
    const doc=await service.create(f.scope,{source_type:'MANUAL_INPUT',raw_content:content},randomUUID());
    const {rows:[job]}=await root.query('SELECT current_task_id FROM text_ingestion_jobs WHERE id=$1',[doc.id]);
    const attempt=await claimTask(job.current_task_id);
    const result=await worker.execute(attempt);
    if(typeof result==='boolean')throw new Error('EXPECTED_TASK_COMPLETION');
    expect(await engine.finish(attempt,result.digest,result.bytes,result.apply)).toBe(true);
    const {rows:[chunk]}=await root.query(`SELECT c.point_id FROM kb_document_keyword_chunks c
     JOIN kb_document_keyword_builds b ON b.id=c.build_id WHERE b.source_id=$1`,[doc.id]);
    if(kind==='retired')await root.query("UPDATE kb_document_keyword_builds SET published=false,status='superseded' WHERE source_id=$1",[doc.id]);
    if(kind==='wrong-target')await root.query(`UPDATE kb_document_keyword_builds
     SET snapshot=jsonb_set(snapshot,'{target,collection}',to_jsonb('old_document_index'::text)) WHERE source_id=$1`,[doc.id]);
    if(kind==='disabled'){
     await root.query('UPDATE text_ingestion_jobs SET workspace_id=$2 WHERE id=$1',[doc.id,secondWorkspace]);
     await root.query('UPDATE kb_document_keyword_builds SET workspace_id=$2 WHERE source_id=$1',[doc.id,secondWorkspace]);
    }
    if(kind==='editing')await service.update(f.scope,doc.id,{raw_content:'pending replacement'},randomUUID(),(await service.get(f.scope,doc.id)).etag);
    hits.push({chunkKey:String(chunk.point_id),content,score:hitKinds.length-rank});
   }
   // Intentionally return every fixture ID to exercise the PG checks even if
   // the index contains incorrect scope labels or points that outlive a build.
   const searchKeyword=vi.fn(async (_query:string,options:SearchOptions)=>{
    expect(options.scope).toEqual({userId:owner.scope.userId,workspaceIds:[owner.workspaceId,secondWorkspace].sort()});
    await root.query("UPDATE workspaces SET state='disabled' WHERE id=$1",[secondWorkspace]);
    return hits.slice(0,options.limit);
   });
   const q=new RagQueryService(pool,settings,{index:()=>({...index,searchKeyword})});
   try{
    const timing=new SearchQueryTiming();
    const result=await q.query(owner.scope,{query:'sharedneedle',sourceType:'file',topK:2},timing);
    expect(timing.snapshot().originBytes).toBe(0);
    expect(searchKeyword.mock.calls.map(([,options])=>options.limit)).toEqual([6]);
    expect(result.results.map(hit=>hit.content)).toEqual(['sharedneedle editing','sharedneedle valid']);
   }finally{await q.close();}
  }finally{await worker.close();}
 });
 it('uses image references to read manual article bodies only while an image is present',async()=>{
  const {scope}=await fixture(),imageId=randomUUID();
  await root.query(`INSERT INTO resources(resource_id,user_id,file_name,mime_type,size_bytes,sha256,object_key,object_version,storage_driver,storage_bucket,status)
   VALUES($1,$2,'fixture.png','image/png',1,$3,$1,'fixture','aliyun-oss',$4,'ready')`,[imageId,scope.userId,'a'.repeat(64),imageConfig.storageAliyunOss!.bucket]);
  const settings={...imageConfig,kb:{...imageConfig.kb,indexLayout:'bm25' as const}};
  const service=new TextIngestionService(pool,settings),worker=new TextIngestionJobs(wp,settings,{index:factory});
  const query=new RagQueryService(pool,settings,{index:factory});
  try{
   const doc=await service.create(scope,{source_type:'MANUAL_INPUT',raw_content:`refneedle ![图](asset://${imageId})`},randomUUID());
   for(const withImage of [true,false]){
    const {rows:[job]}=await root.query<{current_task_id:string}>('SELECT current_task_id FROM text_ingestion_jobs WHERE id=$1',[doc.id]);
    const attempt=await claimTask(job!.current_task_id),done=await worker.execute(attempt);
    if(typeof done==='boolean')throw new Error('EXPECTED_TASK_COMPLETION');
    expect(await engine.finish(attempt,done.digest,done.bytes,done.apply)).toBe(true);
    await vi.waitFor(async()=>{
     const timing=new SearchQueryTiming();
     const {results}=await query.query(scope,{sourceType:'file',documentKey:doc.id,query:'refneedle'},timing);
     expect(results).toHaveLength(1);
     expect(results[0]!.images).toEqual(withImage?[expect.objectContaining({resourceId:imageId})]:[]);
     expect(timing.originBytes>0).toBe(withImage);
    },{timeout:5000});
    if(withImage)await service.update(scope,doc.id,{raw_content:'refneedle edited'},randomUUID(),(await service.get(scope,doc.id)).etag);
   }
  }finally{await query.close();await worker.close();}
 });
 it.each(['bm25','sparse-v1'] as const)('recalls independent imported text with %s and no embedding configuration',async indexLayout=>{
  const f=await fixture();const settings={...config,kb:{...config.kb,indexLayout},rag:{...config.rag,embeddingBaseUrl:undefined,embeddingApiKey:undefined}};
  const service=new TextIngestionService(pool,settings);const input=await service.create(f.scope,{source_type:'MANUAL_INPUT',raw_content:'  文档 keyword PostgreSQL MVCC 😀\n'},randomUUID());
  const row=(await root.query('SELECT current_task_id FROM text_ingestion_jobs WHERE id=$1',[input.id])).rows[0];const a=await engine.claim(row.current_task_id,randomUUID());
  const forbidden=()=>{throw new Error('MODEL_TOKENIZER_MUST_NOT_BE_USED');};
  const text=new TextIngestionJobs(wp,settings,{index:factory,embedding:forbidden,tokenizer:forbidden});
  try{
   const completed=await text.execute(a!);
   if(typeof completed==='boolean')throw new Error('EXPECTED_TASK_COMPLETION');
   expect(await engine.finish(a!,completed.digest,completed.bytes,completed.apply)).toBe(true);
  }finally{await text.close();}
  expect((await root.query('SELECT raw_content FROM text_ingestion_jobs WHERE id=$1',[input.id])).rows[0].raw_content).toBe('  文档 keyword PostgreSQL MVCC 😀\n');
  const q=new RagQueryService(pool,settings,{index:factory,embedding:{model:'qwen3.7-text-embedding-flash',dimensions:1024,embed:forbidden},rerank:{rerank:forbidden}});
  try{const before=targets.length;const r=await q.query(f.scope,{query:'MVCC',sourceType:'file',mode:'hybrid',documentKey:input.id});expect(r.mode).toBe('keyword');expect(r.results.length).toBeGreaterThan(0);expect(new Set(targets.slice(before))).toEqual(new Set([snapshotForSource(settings,'file','markdown').target.collection]));}finally{await q.close();}
 });
 it('Worker lease: a delayed text attempt cannot overwrite the replacement result', async () => {
  const { scope } = await fixture();
  const service = new TextIngestionService(pool, config);
  const input = await service.create(scope, { source_type: 'MANUAL_INPUT', raw_content: 'lease recovery fixture' }, randomUUID());
  const { current_task_id: taskId } = (await root.query<{ current_task_id: string }>(
   'SELECT current_task_id FROM text_ingestion_jobs WHERE id=$1', [input.id])).rows[0]!;
  const schedulerPool = poolFor(loadConfig('scheduler', { ...env, DATABASE_URL: process.env.TEST_DATABASE_SCHEDULER_URL }));
  const scheduler = createTaskScheduler(schedulerPool, { publish: async () => {} });
  const index = mockKnowledgeIndex().keyword;
  const text = new TextIngestionJobs(wp, workerConfig, { index: () => index });
  const worker = createTestTaskEngine(wp, 120_000, { textIngestion: text });
  const old = await claimTask(taskId);
  let resumeOld!: () => void;
  const paused = new Promise<void>(resolve => { resumeOld = resolve; });
  const oldRun = paused.then(() => worker.executeAndFollowHandoff(old)).catch((error: unknown) => error);
  try {
   await root.query("UPDATE tasks SET lease_until='1900-01-01',updated_at='1900-01-01' WHERE id=$1", [taskId]);
   await vi.waitFor(async()=>{
    await scheduler.recover();
    expect((await root.query('SELECT state FROM tasks WHERE id=$1',[taskId])).rows[0].state).toBe('queued');
   },{timeout:5000,interval:50});
   const replacement = await claimTask(taskId);
   expect(replacement.attempt).toBe(old.attempt + 1);
   expect(await worker.executeAndFollowHandoff(replacement)).toBe(true);
   expect((await service.get(scope, input.id)).data.ingest_status).toBe('success');

   resumeOld();
   expect(await oldRun).toMatchObject({ code: 'TEXT_INGESTION_STALE_ATTEMPT' });
   expect(await worker.fail(old, 'TEXT_INGESTION_STALE_ATTEMPT', false)).toBe(false);
   expect((await service.get(scope, input.id)).data).toMatchObject({ ingest_status: 'success', error_msg: null });
   expect((await root.query('SELECT state FROM tasks WHERE id=$1', [taskId])).rows[0]).toEqual({ state: 'succeeded' });
   expect((await root.query('SELECT attempt_no FROM task_results WHERE task_id=$1', [taskId])).rows)
    .toEqual([{ attempt_no: replacement.attempt }]);
  } finally {
   resumeOld();
   await oldRun;
   await Promise.all([text.close(), schedulerPool.end()]);
  }
 });
 it('Worker lease: an interrupted completion rolls back the task receipt and resumes the published index', async () => {
  const { scope } = await fixture();
  const service = new TextIngestionService(pool, config);
  const source = await service.create(scope, { source_type: 'MANUAL_INPUT', raw_content: 'atomic text receipt' }, randomUUID());
  const { current_task_id: taskId } = (await root.query<{ current_task_id: string }>(
   'SELECT current_task_id FROM text_ingestion_jobs WHERE id=$1', [source.id])).rows[0]!;
  const schedulerPool = poolFor(loadConfig('scheduler', { ...env, DATABASE_URL: process.env.TEST_DATABASE_SCHEDULER_URL }));
  const text = new TextIngestionJobs(wp, workerConfig, { index: factory });
  const worker = createTestTaskEngine(wp, 120_000, { textIngestion: text });
  const unavailable = vi.fn(() => { throw new Error('index factory must not run again'); });
  const resumedText = new TextIngestionJobs(wp, workerConfig, { index: unavailable });
  const resumedWorker = createTestTaskEngine(wp, 120_000, { textIngestion: resumedText });
  const read = async () => {
   const state = (await root.query(`SELECT j.ingest_status,t.state,
     (SELECT count(*)::int FROM task_results r WHERE r.task_id=t.id) AS results
     FROM text_ingestion_jobs j JOIN tasks t ON t.id=j.current_task_id WHERE j.id=$1`, [source.id])).rows[0];
   return state;
  };
  try {
   const first = await claimTask(taskId);
   const finish = worker.finish.bind(worker);
   vi.spyOn(worker, 'finish').mockImplementationOnce((attempt, digest, bytes, apply) =>
    finish(attempt, digest, bytes, async tx => {
     await apply?.(tx);
     throw new Error('completion transaction interrupted');
    }));
   await expect(worker.executeAndFollowHandoff(first)).rejects.toThrow('completion transaction interrupted');
   expect(await read()).toEqual({ ingest_status: 'chunking', state: 'running', results: 0 });
   expect((await root.query('SELECT published FROM kb_document_keyword_builds WHERE source_id=$1', [source.id])).rows)
    .toEqual([{ published: true }]);

   await root.query("UPDATE tasks SET lease_until='1900-01-01',updated_at='1900-01-01' WHERE id=$1", [taskId]);
   const scheduler=createTaskScheduler(schedulerPool,{publish:async()=>{}});
   await vi.waitFor(async()=>{
    await scheduler.recover();
    expect((await root.query('SELECT state FROM tasks WHERE id=$1',[taskId])).rows[0].state).toBe('queued');
   },{timeout:5000,interval:50});
   const next = await claimTask(taskId);
   expect(next.attempt).toBe(first.attempt + 1);
   expect(await resumedWorker.executeAndFollowHandoff(next)).toBe(true);
   expect(unavailable).not.toHaveBeenCalled();
   expect(await read()).toEqual({ ingest_status: 'success', state: 'succeeded', results: 1 });
   await vi.waitFor(async()=>expect((await queries.query(scope, { query: 'atomic text receipt', sourceType: 'file', documentKey: source.id })).results)
    .toEqual([expect.objectContaining({ content: 'atomic text receipt' })]),{timeout:5000});
   expect((await root.query('SELECT attempt_no FROM task_results WHERE task_id=$1', [taskId])).rows)
    .toEqual([{ attempt_no: next.attempt }]);
  } finally {
   await Promise.all([text.close(), resumedText.close(), schedulerPool.end()]);
  }
 });
 it('Worker lease: a text edit rejects the old task receipt and replaces its published index', async () => {
  const { scope } = await fixture();
  const service = new TextIngestionService(pool, config);
  const source = await service.create(scope, { source_type: 'MANUAL_INPUT', raw_content: 'old evidence' }, randomUUID());
  const before = await service.get(scope, source.id);
  const text = new TextIngestionJobs(wp, workerConfig, { index: factory });
  const worker = createTestTaskEngine(wp, 120_000, { textIngestion: text });
  try {
   const taskId = (await root.query<{ current_task_id: string }>(
    'SELECT current_task_id FROM text_ingestion_jobs WHERE id=$1', [source.id])).rows[0]!.current_task_id;
   const first = await claimTask(taskId);
   const finish = worker.finish.bind(worker);
   vi.spyOn(worker, 'finish').mockImplementationOnce(async (...args) => {
    await service.update(scope, source.id, { raw_content: 'replacement evidence' }, randomUUID(), before.etag);
    return finish(...args);
   });
   expect(await worker.executeAndFollowHandoff(first)).toBe(false);
   expect((await service.get(scope, source.id)).data).toMatchObject({ raw_content: 'replacement evidence', ingest_status: 'pending' });
   const {rows:[oldBuild]}=await root.query<{id:string}>(`SELECT id FROM kb_document_keyword_builds
     WHERE source_id=$1 AND task_id=$2 AND published`,[source.id,taskId]);
   expect(oldBuild).toBeDefined();
   const fadingHits=(await queries.query(scope, { query: 'old evidence', sourceType: 'file', documentKey: source.id })).results;
   expect(fadingHits.length).toBeLessThanOrEqual(1);
   for (const hit of fadingHits) expect(hit).toMatchObject({
    documentKey:source.id,content:'old evidence',metadata:{buildId:oldBuild!.id},
   });
   expect((await root.query('SELECT id FROM task_results WHERE task_id=$1', [taskId])).rows).toEqual([]);
   const next = (await root.query<{ current_task_id: string }>(
    'SELECT current_task_id FROM text_ingestion_jobs WHERE id=$1', [source.id])).rows[0]!.current_task_id;
   expect(next).not.toBe(taskId);
   expect(await worker.executeAndFollowHandoff(await claimTask(next))).toBe(true);
   await vi.waitFor(async()=>expect((await queries.query(scope, { query: 'replacement evidence', sourceType: 'file', documentKey: source.id })).results)
    .toEqual([expect.objectContaining({ content: 'replacement evidence' })]),{timeout:5000});
   expect((await root.query(`SELECT task_id FROM kb_document_keyword_builds WHERE source_id=$1 AND published`,[source.id])).rows)
    .toEqual([{task_id:next}]);
  } finally {
   await text.close();
  }
 });
 it.each(['task','source'] as const)('Worker lease: indexing creates no build if the lease expires waiting for the %s lock', async lock => {
  const { scope, workspaceId } = await fixture();
  const content = 'lease lock fixture';
  const input = await new TextIngestionService(pool, config)
   .create(scope, { source_type: 'MANUAL_INPUT', raw_content: content }, randomUUID());
  const { current_task_id: taskId, content_hash: revision } = (await root.query<{ current_task_id: string; content_hash: string }>(
   'SELECT current_task_id,content_hash FROM text_ingestion_jobs WHERE id=$1', [input.id])).rows[0]!;
  const attempt = await claimTask(taskId);
  const index = mockKnowledgeIndex().keyword;
  const indexer = new KnowledgeIndexJobs(wp, workerConfig, { index: () => index });
  const blocker = await pool.connect();
  let indexing: Promise<unknown> | undefined;
  try {
   await root.query("UPDATE tasks SET lease_until=clock_timestamp()+interval '2 seconds' WHERE id=$1", [taskId]);
   await blocker.query('BEGIN');
   const { pid } = (await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!;
   if (lock==='task') await blocker.query('SELECT id FROM tasks WHERE id=$1 FOR UPDATE', [taskId]);
   else await blocker.query('SELECT id FROM text_ingestion_jobs WHERE id=$1 FOR UPDATE', [input.id]);
   indexing = indexer.indexSource({
    type: 'text', id: input.id, revision, content, userId: scope.userId, workspaceId, format: 'markdown',
   }, attempt, snapshotForSource(workerConfig, 'file', 'markdown')).catch((error: unknown) => error);

   await vi.waitFor(async () => {
    const { waiting } = (await root.query<{ waiting: boolean }>(`SELECT EXISTS(
     SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND $1::int=ANY(pg_blocking_pids(pid))
    ) AS waiting`, [pid])).rows[0]!;
    expect(waiting).toBe(true);
   }, { interval: 10, timeout: 1000 });
   expect((await root.query('SELECT lease_until>clock_timestamp() AS live FROM tasks WHERE id=$1', [taskId])).rows[0]!.live).toBe(true);
   await root.query('SELECT pg_sleep(greatest(0,extract(epoch FROM lease_until-clock_timestamp()))+0.03) FROM tasks WHERE id=$1', [taskId]);
   await blocker.query('COMMIT');
   expect(await indexing).toMatchObject({ code: 'KB_LEASE_LOST' });
   expect((await root.query('SELECT id FROM kb_document_keyword_builds WHERE source_id=$1', [input.id])).rows).toEqual([]);
  } finally {
   await blocker.query('ROLLBACK');
   blocker.release();
   await indexing;
   await root.query("UPDATE tasks SET state='cancelled',lease_owner=NULL,lease_until=NULL WHERE id=$1", [taskId]);
   await root.query("UPDATE task_outbox SET status='superseded' WHERE task_id=$1", [taskId]);
  }
 });
 it('plugs a keyword-only class backend into durable jobs and queries without Milvus or model methods',async()=>{
  class AlternateKeywordBackend implements KeywordIndex {
   readonly kind='keyword';private readonly delegate=mockKnowledgeIndex().keyword;
   async ensureReady(){await this.delegate.ensureReady();}
   async upsert(points:readonly KeywordPoint[]){await this.delegate.upsert(points);}
   async searchKeyword(query:string,options:SearchOptions){return this.delegate.searchKeyword(query,options);}
   async deletePoints(ids:readonly string[]){await this.delegate.deletePoints(ids);}
   async close(){await this.delegate.close();}
  }
  const backend=new AlternateKeywordBackend(),select=vi.fn(()=>backend),f=await fixture();
  const settings={...config,rag:{...config.rag,embeddingBaseUrl:undefined,embeddingApiKey:undefined}};
  const alternative:IndexFactory=snapshot=>knowledgeIndex(settings,snapshot,{keyword:select});
  const input=await new TextIngestionService(pool,settings).create(f.scope,{source_type:'MANUAL_INPUT',raw_content:'portable keyword needle'},randomUUID());
  const row=(await root.query('SELECT current_task_id FROM text_ingestion_jobs WHERE id=$1',[input.id])).rows[0];
  const a=await engine.claim(row.current_task_id,randomUUID());expect(a).not.toBeNull();
  const forbidden=()=>{throw new Error('KEYWORD_MUST_NOT_USE_MODEL');};
  const result=await new TextIngestionJobs(wp,settings,{index:alternative,embedding:forbidden,tokenizer:forbidden}).execute(a!);
  if(typeof result==='boolean')throw new Error('EXPECTED_TASK_COMPLETION');
  expect(await engine.finish(a!,result.digest,result.bytes,result.apply)).toBe(true);
  const q=new RagQueryService(pool,settings,{index:alternative,embedding:{model:'unused',dimensions:1024,embed:forbidden}});
  try{
   const response=await q.query(f.scope,{query:'needle',sourceType:'file',documentKey:input.id});
   expect(response.results).toHaveLength(1);expect(response.results[0]!.content).toBe('portable keyword needle');
   expect(select).toHaveBeenCalled();expect(backend).not.toHaveProperty('hybridSearch');
  }finally{await q.close();}
 });
 it('accepts file intents without a deployment toggle and reports missing nodes at execution while manual text remains available',async()=>{
  const originalNodes=(await root.query('SELECT * FROM processing_nodes')).rows;await root.query('DELETE FROM processing_nodes');
  const f=await fixture(),api=await buildApiServer({config}),nodes=new ProcessingNodes(wp,workerConfig);
  try{
   for(const[fileName,mimeType]of [['document.txt','text/plain'],['document.md','text/markdown'],['document.csv','text/csv'],['document.pdf','application/pdf'],['document.docx','application/vnd.openxmlformats-officedocument.wordprocessingml.document']]){
    const headers={...fixtureScopeHeaders(f.bearer),'x-idempotency-key':randomUUID()};
    const result=await api.inject({method:'POST',url:'/api/v1/rag/ingestions',headers,payload:{ossUrl:'https://fixture.test/'+fileName,fileName,mimeType}});
    expect(result.statusCode,result.body).toBe(200);
    const text=await api.inject({method:'POST',url:'/api/v1/text-ingestions',headers,payload:{source_type:'FILE_UPLOAD',origin_resource_uri:'https://fixture.test/'+fileName}});
    expect(text.statusCode,text.body).toBe(200);
   }
   expect(Number((await root.query('SELECT count(*) FROM rag_ingestion_versions WHERE user_id=$1',[f.scope.userId])).rows[0].count)).toBe(5);
   expect(Number((await root.query('SELECT count(*) FROM text_ingestion_jobs WHERE created_by=$1',[f.scope.userId])).rows[0].count)).toBe(5);
   expect(Number((await root.query("SELECT count(*) FROM tasks WHERE user_id=$1 AND kind IN ('rag.document-ingest','text.ingest')",[f.scope.userId])).rows[0].count)).toBe(10);
   const execute=vi.fn();await expect(nodes.withNode('document',{requestId:randomUUID(),fingerprint:'f'.repeat(64)},execute)).rejects.toMatchObject({code:'PROCESSING_NODE_UNAVAILABLE'});expect(execute).not.toHaveBeenCalled();
   const manual=await api.inject({method:'POST',url:'/api/v1/text-ingestions',headers:{...fixtureScopeHeaders(f.bearer),'x-idempotency-key':randomUUID()},payload:{source_type:'MANUAL_INPUT',raw_content:'手动正文保持可用'}});
   expect(manual.statusCode,manual.body).toBe(200);expect(manual.json().data.raw_content).toBe('手动正文保持可用');
  }finally{await nodes.close();await api.close();for(const row of originalNodes)await root.query('INSERT INTO processing_nodes(id,config,revision,created_at,updated_at) VALUES($1,$2,$3,$4,$5)',[row.id,JSON.stringify(row.config),row.revision,row.created_at,row.updated_at]);}
 });
 it.each(['same URL','renewed Resource URL'] as const)('RAG versions: only the newer %s can publish when the older write finishes late',async kind=>{
  const {scope}=await fixture(),fileName='versions.md',mimeType='text/markdown';
  const cfg=kind==='same URL'?config:mockOssUploadConfig(config);
  let firstUrl='https://fixture.test/versions.md',secondUrl=firstUrl;
  let sourceResourceId:string|undefined;
  if(kind==='renewed Resource URL'){
   const oss=cfg.storageAliyunOss!,host=`${oss.bucket}.${new URL(oss.endpoint).hostname}`;
   cfg.rag={...cfg.rag,sourceAllowedHosts:[host]};
   sourceResourceId=randomUUID();
   await root.query(`INSERT INTO resources(resource_id,user_id,file_name,mime_type,size_bytes,object_key,object_version,storage_driver,storage_bucket,status)
    VALUES($1::uuid,$2,$3,$4,3,$1::uuid,'etag:version-fixture','aliyun-oss',$5,'ready')`,[sourceResourceId,scope.userId,fileName,mimeType,oss.bucket]);
   firstUrl=`https://${host}/${oss.keyPrefix}/${sourceResourceId}?signature=one`;
   secondUrl=`https://${host}/${oss.keyPrefix}/${sourceResourceId}?signature=two`;
  }
  const repo=new RagIngestionRepository(pool,cfg),parseRunId=randomUUID();
  const first=await repo.create(scope,{ossUrl:firstUrl,fileName,mimeType,sourceResourceId,parseRunId,idempotencyKey:randomUUID()});
  if(sourceResourceId){
   const replay=await repo.create(scope,{ossUrl:secondUrl,fileName,mimeType,sourceResourceId,parseRunId,idempotencyKey:randomUUID()});
   expect(replay).toMatchObject({jobId:first.jobId,documentVersionId:first.documentVersionId,reused:true});
  }
  const second=await repo.create(scope,{ossUrl:secondUrl,fileName,mimeType,sourceResourceId,parseRunId:randomUUID(),idempotencyKey:randomUUID()});
  await root.query(`UPDATE rag_ingestion_versions SET created_at='2026-12-14 00:00:00+00' WHERE id=ANY($1::uuid[])`,[[first.documentVersionId,second.documentVersionId]]);
  await saveParsedFile(first.documentVersionId,'versionrace first body');
  await saveParsedFile(second.documentVersionId,'versionrace second body');
  let started!:()=>void,release!:()=>void;
  const olderEntered=new Promise<void>(resolve=>{started=resolve;}),gate=new Promise<void>(resolve=>{release=resolve;});
  const pipeline=new RagIngestionJobs(wp,workerConfig,storageFor(config),{kb:{index:snapshot=>{
   const index=requireIndexKind(factory(snapshot),'keyword');
   const upsert:KeywordIndex['upsert']=async(points,options)=>{
    if(points[0]?.sourceId===first.documentVersionId){started();await gate;}
    await index.upsert(points,options);
   };
   return {...index,upsert};
  }}});
  const olderAttempt=await claimTask(first.jobId);
  const older=pipeline.execute(olderAttempt).then(()=>null,(error:unknown)=>error);
  let newer:Promise<unknown>|undefined;
  try{
   await Promise.race([olderEntered,older.then(error=>{throw error??new Error('TEST_OLDER_BATCH_DID_NOT_START');})]);
   newer=finishFile(pipeline,second.jobId).catch((error:unknown)=>error);
   await vi.waitFor(async()=>expect(await visibleFiles(scope.userId)).toEqual([second.documentVersionId]),{interval:15,timeout:4000});
   release();
   const oldResult=await older;
   expect(await newer).toBeUndefined();
   expect(await visibleFiles(scope.userId)).toEqual([second.documentVersionId]);
   expect(oldResult).toMatchObject({code:'RAG_VERSION_SUPERSEDED',retryable:false});
   expect(await engine.fail(olderAttempt,'RAG_VERSION_SUPERSEDED',false)).toBe(true);
   expect((await root.query('SELECT state,retryable FROM tasks WHERE id=$1',[first.jobId])).rows).toEqual([{state:'failed',retryable:false}]);
   const hits=await queries.query(scope,{query:'versionrace',sourceType:'file'});
   expect(hits.results.map(hit=>hit.documentKey)).toEqual([second.documentVersionId]);
   if(sourceResourceId){
    await switchFileWorkspace(scope.userId);
    await expect(repo.create(scope,{ossUrl:secondUrl,fileName,mimeType,sourceResourceId,parseRunId,idempotencyKey:randomUUID()}))
     .rejects.toMatchObject({code:'DOCUMENT_EXTRACTION_BATCH_CONFLICT'});
   }
   const deleted=await repo.action(scope,second.jobId,'delete');
   await finishFile(pipeline,deleted.jobId);
   expect(await visibleFiles(scope.userId)).toEqual([]);
  }finally{release();await Promise.allSettled([older,newer]);await pipeline.close();}
 },20_000);
 it('RAG versions: concurrent admissions assign distinct ordered versions to one source',async()=>{
  const {scope}=await fixture(),repo=new RagIngestionRepository(pool,config);
  const input={ossUrl:'https://fixture.test/parallel.md',fileName:'parallel.md',mimeType:'text/markdown'};
  const created=await Promise.all(Array.from({length:8},()=>repo.create(scope,{...input,idempotencyKey:randomUUID()})));
  expect(new Set(created.map(result=>result.jobId)).size).toBe(8);
  const {rows}=await root.query(`SELECT source_version::int AS version FROM rag_ingestion_versions
   WHERE user_id=$1 ORDER BY source_version`,[scope.userId]);
  expect(rows.map(row=>row.version)).toEqual([1,2,3,4,5,6,7,8]);
  const distinct=await repo.create(scope,{...input,ossUrl:input.ossUrl+'?edition=2',idempotencyKey:randomUUID()});
  expect((await root.query('SELECT source_version::int AS version FROM rag_ingestion_versions WHERE id=$1',[distinct.documentVersionId])).rows)
   .toEqual([{version:1}]);
 });
 it.each([false,true])('RAG versions: identical URLs publish independently across a user’s workspaces (same request=%s)',async sameRequest=>{
  const {scope}=await fixture(),repo=new RagIngestionRepository(pool,config);
  const input={ossUrl:'https://fixture.test/workspace.md',fileName:'workspace.md',mimeType:'text/markdown'};
  const first=await repo.create(scope,input);
  await switchFileWorkspace(scope.userId);
  const second=await repo.create(scope,sameRequest?input:{...input,idempotencyKey:randomUUID()});
  expect(second.documentVersionId).not.toBe(first.documentVersionId);
  await root.query(`UPDATE rag_ingestion_versions SET created_at='2026-12-13 00:00:00+00' WHERE id=$1`,[first.documentVersionId]);
  await saveParsedFile(first.documentVersionId,'workspaceevidence first');
  await saveParsedFile(second.documentVersionId,'workspaceevidence second');
  const worker=new RagIngestionJobs(wp,workerConfig,storageFor(config),{kb:deps});
  try{
   await finishFile(worker,second.jobId);
   await finishFile(worker,first.jobId);
   expect(await visibleFiles(scope.userId)).toEqual([first.documentVersionId,second.documentVersionId].sort());
  }finally{await worker.close();}
 });
 it('RAG versions: a failed replacement or deleting that candidate retains the last published version',async()=>{
  const {scope}=await fixture(),repo=new RagIngestionRepository(pool,config);
  const input={ossUrl:'https://fixture.test/replacement.md',fileName:'replacement.md',mimeType:'text/markdown'};
  const first=await repo.create(scope,input),second=await repo.create(scope,{...input,idempotencyKey:randomUUID()});
  await saveParsedFile(first.documentVersionId,'versionstable first');
  await saveParsedFile(second.documentVersionId,'versionstable failed candidate');
  const worker=new RagIngestionJobs(wp,workerConfig,storageFor(config),{kb:deps});
  const index=mockKnowledgeIndex().keyword;
  const failing=new RagIngestionJobs(wp,workerConfig,storageFor(config),{kb:{index:()=>({...index,upsert:async()=>{throw new Error('TEST_INDEX_FAILURE');}})}});
  try{
   await finishFile(worker,first.jobId);
   await expect(failing.execute(await claimTask(second.jobId))).rejects.toMatchObject({code:'KB_INDEX_PARTIAL_FAILURE'});
   expect(await visibleFiles(scope.userId)).toEqual([first.documentVersionId]);
   const deleted=await repo.action(scope,second.jobId,'delete');
   await finishFile(worker,deleted.jobId);
   expect(await visibleFiles(scope.userId)).toEqual([first.documentVersionId]);
  }finally{await Promise.all([worker.close(),failing.close()]);}
 });
 it('RAG versions: deletion during a replacement write fences publication of the deleted candidate',async()=>{
  const {scope}=await fixture(),repo=new RagIngestionRepository(pool,config);
  const input={ossUrl:'https://fixture.test/delete-candidate.md',fileName:'delete-candidate.md',mimeType:'text/markdown'};
  const original=await repo.create(scope,input),candidate=await repo.create(scope,{...input,idempotencyKey:randomUUID()});
  await saveParsedFile(original.documentVersionId,'deletefence published body');
  await saveParsedFile(candidate.documentVersionId,'deletefence candidate body');
  let enter!:()=>void,release!:()=>void;
  const entered=new Promise<void>(resolve=>{enter=resolve;}),gate=new Promise<void>(resolve=>{release=resolve;});
  const worker=new RagIngestionJobs(wp,workerConfig,storageFor(config),{kb:{index:snapshot=>{
   const index=requireIndexKind(factory(snapshot),'keyword');
   const upsert:KeywordIndex['upsert']=async(points,options)=>{
    if(points[0]?.sourceId===candidate.documentVersionId){enter();await gate;}
    await index.upsert(points,options);
   };
   return {...index,upsert};
  }}});
  let running:Promise<unknown>|undefined;
  try{
   await finishFile(worker,original.jobId);
   running=worker.execute(await claimTask(candidate.jobId)).then(()=>null,(error:unknown)=>error);
   await Promise.race([entered,running.then(error=>{throw error??new Error('TEST_CANDIDATE_DID_NOT_START');})]);
   const deleted=await repo.action(scope,candidate.jobId,'delete');
   release();
   expect(await running).toBeInstanceOf(Error);
   await finishFile(worker,deleted.jobId);
   expect(await visibleFiles(scope.userId)).toEqual([original.documentVersionId]);
   const hits=await queries.query(scope,{query:'deletefence',sourceType:'file'});
   expect(hits.results.map(hit=>hit.documentKey)).toEqual([original.documentVersionId]);
  }finally{release();if(running)await running;await worker.close();}
 },20_000);
 it('RAG versions: migration classifies legacy identities and retires older publications deterministically',async()=>{
  const client=await root.connect();
  const fixtureName='rag_probe_'+randomUUID().slice(0,8),table='public.'+fixtureName;
  const fixtureSql=(sql:string)=>sql.replaceAll('public.rag_ingestion_versions',table)
   .replace(/\brag_ingestion_([a-z_]+)\b/gu,(_name,suffix:string)=>`${fixtureName}_${suffix}`);
  try{
   await client.query('BEGIN');
   // This schema clone and every fixture row disappear together at rollback.
   await client.query(`CREATE TABLE ${table} (LIKE public.rag_ingestion_versions INCLUDING DEFAULTS)`);
   await client.query(fixtureSql(`ALTER TABLE public.rag_ingestion_versions DROP COLUMN source_key, DROP COLUMN source_version,
    ADD CONSTRAINT rag_ingestion_versions_user_id_idempotency_key_key UNIQUE (user_id,idempotency_key)`));
   const user=randomUUID(),workspace=randomUUID(),other=randomUUID(),resource=randomUUID(),sharedBatch=randomUUID();
   const signed='https://fixture.test/resource.md?signature=',plain='https://fixture.test/legacy.md';
   const examples=[
    {url:signed+'first',workspace,parserId:resource,objectKey:resource,version:1,active:false,key:`resource:${resource}`},
    {url:signed+'second',workspace,parserId:resource,objectKey:resource,batch:sharedBatch,version:2,active:true,key:`resource:${resource}`},
    {url:plain,workspace,version:1,active:false},
    {url:plain,workspace,version:2,active:false,deleted:true},
    {url:plain+'?page=2',workspace,version:1,active:true},
    {url:plain,workspace:other,version:1,active:true},
    {url:plain+'?legacy=ambiguous',workspace,parserId:'unknown',objectKey:resource,version:1,active:true},
    {url:plain+'?legacy=downloaded',workspace,objectKey:resource,version:1,active:true},
    {url:signed+'historic',workspace:other,parserId:resource,objectKey:resource,batch:sharedBatch,version:1,active:true,key:`resource:${resource}`},
   ];
   const expected=[];
   for(const [i,row] of examples.entries()){
    const id=`10000000-0000-4000-8000-${String(i+1).padStart(12,'0')}`;
    const snapshot={parser:{sourceResourceId:row.parserId??id,parseRunId:row.batch??randomUUID()}};
    await client.query(`INSERT INTO ${table}
      (id,user_id,workspace_id,idempotency_key,source_url,source_file_name,source_mime_type,source_object_key,mode,status,current_stage,
       document_key,processing_snapshot,created_at,active,deleted_at)
      VALUES($1::uuid,$2,$3,$1::text,$4,'legacy.md','text/markdown',$5,'plain_text','SUCCEEDED','SUCCEEDED',$1::text,$6::jsonb,
       '2026-12-12 00:00:00+00',true,CASE WHEN $7::boolean THEN now() END)`,
      [id,user,row.workspace,row.url,row.objectKey??null,JSON.stringify(snapshot),row.deleted??false]);
    expected.push({id,source_key:row.key??'url:'+createHash('sha256').update(row.url).digest('hex'),version:row.version,active:row.active});
   }
   const migration=await readFile(new URL('../../migrations/0047_rag_file_source_versions.sql',import.meta.url),'utf8');
   await client.query(fixtureSql(migration));
   expect((await client.query(`SELECT id,source_key,source_version::int AS version,active FROM ${table} ORDER BY id`)).rows)
    .toEqual(expected);
   await expect(client.query(`UPDATE ${table} SET active=true WHERE id=$1`,[expected[0]!.id]))
    .rejects.toMatchObject({code:'23505',constraint:`${fixtureName}_one_published_source`});
  }finally{try{await client.query('ROLLBACK');}finally{client.release();}}
 });
 it('resumes keyword indexing and TOC from persisted external canonical Markdown',async()=>{
  const f=await fixture();const settings=config;
  const repo=new RagIngestionRepository(pool,settings);
  const created=await repo.create(f.scope,{ossUrl:'https://fixture.test/document.md',fileName:'document.md',mimeType:'text/markdown'});
  const source=storageFor(config),canonical='# Document\n\nPostgreSQL MVCC 资料关键词。\n',data=Buffer.from(canonical),canonicalUri='fixture-extracted.md';
  await source.put(canonicalUri,Readable.from([data]),'text/markdown',1000);
  const sha=createHash('sha256').update(data).digest('hex');
  // The external parser already committed its output; this fixture covers indexing recovery only.
  await root.query("UPDATE rag_ingestion_versions SET canonical_content_uri=$2,raw_markdown_uri=$2,content_hash=$3,parser_provider='xberg',status='PARSED',current_stage='PARSED' WHERE id=$1",[created.documentVersionId,canonicalUri,sha]);
  await root.query("UPDATE tasks SET queue='indexing' WHERE id=$1",[created.jobId]);
  const a=await engine.claim(created.jobId,randomUUID());expect(a).not.toBeNull();
  const pipeline=new RagIngestionJobs(wp,workerConfig,source,{kb:{index:factory,embedding:()=>{throw new Error('MODEL_CALLED');}}});
  try{
   await pipeline.execute(a!);
   expect((await root.query('SELECT * FROM kb_document_keyword_builds WHERE source_id=$1',[created.documentVersionId])).rows[0]).toMatchObject({published:true,status:'ready'});
   const saved=(await root.query('SELECT canonical_content_uri,content_hash,status,toc_status,toc FROM rag_ingestion_versions WHERE id=$1',[created.documentVersionId])).rows[0];
   expect(saved).toMatchObject({canonical_content_uri:canonicalUri,content_hash:sha,status:'SUCCEEDED',toc_status:'ready'});
   expect(saved.toc).toEqual(expect.arrayContaining([expect.objectContaining({title:'Document'})]));
   await vi.waitFor(async()=>{
    const {results}=await queries.query(f.scope,{query:'MVCC',sourceType:'file',documentKey:created.documentVersionId});
    expect(results).toContainEqual(expect.objectContaining({
     content:canonical,sourceStart:0,sourceEnd:canonical.length,sourceType:'file',documentKey:created.documentVersionId,
    }));
   },{timeout:5000});
  }finally{await pipeline.close();}
 });
 it('Worker lease: an expired file attempt cannot write a TOC failure', async () => {
  const { scope } = await fixture();
  const doc = await new RagIngestionRepository(pool, config).create(scope, {
   ossUrl: 'https://fixture.test/stale-toc.md', fileName: 'stale-toc.md', mimeType: 'text/markdown',
  });
  const storage = storageFor(config), uri = 'fixture-' + doc.documentVersionId + '.md';
  const content = Buffer.from('# Extracted heading\n\nDocument evidence');
  await storage.put(uri, Readable.from([content]), 'text/markdown', content.length);
  await root.query(`UPDATE rag_ingestion_versions SET status='PARSED',current_stage='PARSED',
     canonical_content_uri=$2,content_hash=$3 WHERE id=$1`,
  [doc.documentVersionId, uri, createHash('sha256').update(content).digest('hex')]);
  await root.query("UPDATE tasks SET queue='indexing' WHERE id=$1",[doc.jobId]);
  const attempt = await claimTask(doc.jobId);
  const worker = new RagIngestionJobs(wp, workerConfig, storage, { kb: deps, analyze: async () => {
   await root.query("UPDATE tasks SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1", [doc.jobId]);
   throw new Error('analysis failed after ownership expired');
  } });
  try {
   await expect(worker.execute(attempt)).rejects.toMatchObject({ code: 'RAG_STALE_ATTEMPT' });
   expect((await root.query('SELECT status,toc_status,toc_error FROM rag_ingestion_versions WHERE id=$1', [doc.documentVersionId])).rows)
    .toEqual([{ status: 'SEGMENTING', toc_status: 'pending', toc_error: null }]);
   expect((await root.query('SELECT id FROM kb_document_keyword_builds WHERE source_id=$1', [doc.documentVersionId])).rows).toEqual([]);
  } finally {
   await worker.close();
  }
 });
 it('restores a deleted content asset by recreating missing points rather than trusting retired metadata',async()=>{
  const f=await create();await runContentAsset(f.contentAsset.contentAssetId);await assets.deleteContentAsset(f.scope,f.contentAsset.contentAssetId,f.contentAsset.etag,randomUUID());
  const t=(await root.query("SELECT id FROM tasks WHERE user_id=$1 AND kind='kb.content-asset-cleanup'",[f.scope.userId])).rows[0];
  // claim can legitimately return null until the persisted available_at is due;
  // use the same bounded readiness check as runContentAsset instead of a non-null cast.
  const a=await vi.waitFor(async()=>{const claim=await engine.claim(t.id,randomUUID());expect(claim).toBeTruthy();return claim!;},{interval:20,timeout:3000});
  await jobs.executeCleanup(a);
  const deleted=await assets.getContentAsset(f.scope,f.contentAsset.contentAssetId);await assets.deleteContentAsset(f.scope,f.contentAsset.contentAssetId,deleted.etag,randomUUID(),true);await runContentAsset(f.contentAsset.contentAssetId);
  expect((await queries.query(f.scope,{query:'MVCC',mode:'keyword',documentKey:f.contentAsset.contentAssetId})).results.length).toBeGreaterThan(0);
 });
 it('Worker lease: a cleanup that loses its lease cannot acknowledge completion', async () => {
  const f = await create('retiring chunk');
  const id = f.contentAsset.contentAssetId;
  const build = await runContentAsset(id);
  await assets.updateContentAsset(f.scope,id,{parts:{raw:''}},f.contentAsset.etag,randomUUID());
  const task = (await root.query<{ id:string }>(
   "SELECT id FROM tasks WHERE user_id=$1 AND kind='kb.content-asset-cleanup'",[f.scope.userId])).rows[0]!;
  const attempt = await claimTask(task.id);
  const index = requireIndexKind(factory(build.snapshot),'hybrid');
  const cleaner = new KnowledgeIndexJobs(wp,workerConfig,{ index:()=>({
   ...index, deletePoints:async ids=>{
    await index.deletePoints(ids);
    await root.query("UPDATE tasks SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1",[task.id]);
   },
  }) });
  try{
   await expect(cleaner.cleanup('content_asset',id,attempt)).rejects.toMatchObject({code:'KB_LEASE_LOST'});
   expect((await root.query('SELECT status,published,cleanup_status FROM kb_content_asset_hybrid_builds WHERE id=$1',[build.id])).rows)
    .toEqual([{status:'deleted',published:false,cleanup_status:'pending'}]);
   expect((await queries.query(f.scope,{query:'retiring chunk',documentKey:id})).results).toEqual([]);
  }finally{await index.close();}
 });
 it('clears an empty edited body from recall immediately and schedules accurate point cleanup',async()=>{
  const f=await create();await runContentAsset(f.contentAsset.contentAssetId);await assets.updateContentAsset(f.scope,f.contentAsset.contentAssetId,{parts:{raw:'  \n'}},f.contentAsset.etag,randomUUID());
  expect((await queries.query(f.scope,{query:'MVCC',mode:'keyword',documentKey:f.contentAsset.contentAssetId})).results).toEqual([]);
  const t=(await root.query("SELECT id FROM tasks WHERE user_id=$1 AND kind='kb.content-asset-cleanup'",[f.scope.userId])).rows[0];expect(t).toBeTruthy();const a=await engine.claim(t.id,randomUUID());await jobs.executeCleanup(a!);
 });
 it('returns the ranked snapshot when an edit arrives during rerank and skips the retired hit on the next query',async()=>{
  const f=await create();await runContentAsset(f.contentAsset.contentAssetId);
  const q=new RagQueryService(pool,config,{index:factory,embedding:{model:'qwen3.7-text-embedding-flash',dimensions:1024,embed:async t=>kbEmbedding(config,snapshotForSource(config,'content_asset','markdown')).embed(t)},rerank:{rerank:async(_q,candidates)=>{await assets.updateContentAsset(f.scope,f.contentAsset.contentAssetId,{parts:{raw:'entirely replaced'}},f.contentAsset.etag,randomUUID());return candidates.map(c=>({...c,rerankScore:1}));}}});
  try{
   const input={query:'MVCC',documentKey:f.contentAsset.contentAssetId};
   expect((await q.query(f.scope,input)).results[0]).toMatchObject({content:f.contentAsset.parts.raw!.contentMarkdown});
   expect((await q.query(f.scope,input)).results).toEqual([]);
  }finally{await q.close();}
 });
 it('Worker lease: stops new index batches after losing the real source lock and reacquires it on retry', async () => {
  const { scope } = await fixture(false);
  const settings = { ...config, rag: { ...config.rag, embeddingBatchSize: 1, indexingConcurrency: 1, embeddingMaxRetries: 0 } };
  const service = new ContentAssetService(pool, settings.appTokenSecret!, settings);
  const { contentAssetId: id } = await service.createContentAsset(scope, {
   sourceKind: 'home_upload', title: 'Lock fixture', parts: { raw: '# First\nfirst batch\n\n# Second\nsecond batch' },
  }, randomUUID());
  const build = await latest(id), attempt = await claimTask(build.task_id);
  const index = mockKnowledgeIndex(), model = kbEmbedding(settings, build.snapshot);
  const lockKey = 'kb:content_asset:' + id;
  // Observe real pg calls without replacing them. Only disconnect this fixture's lock socket.
  const calls = vi.spyOn(pg.Client.prototype, 'query');
  const lockCalls = () => calls.mock.calls.flatMap(([sql, values], i) =>
   typeof sql === 'string' && /pg_(?:try_)?advisory_lock\(/u.test(sql) && Array.isArray(values) && values[0] === lockKey
    ? [calls.mock.contexts[i] as pg.Client] : []);
  let disconnected = false;
  const embed = vi.fn(async (texts: string[]) => {
   if (!disconnected) {
    await disconnectFixtureSession(lockCalls()[0]);
    disconnected = true;
   }
   // The in-flight model still returns a valid vector after the disconnect.
   return model.embed(texts);
  });
  const indexer = new ContentAssetIndexJobs(wp, workerConfig, {
   index: () => index, embedding: () => ({ model: model.model, dimensions: model.dimensions, embed }),
  });
  try {
   const outcome = await indexer.execute(attempt).catch((error: unknown) => error);
   expect(disconnected).toBe(true);
   const interrupted = await latest(id);
   expect({ outcome, batches: embed.mock.calls.length, points: index.points.size, published: interrupted.published })
    .toMatchObject({ outcome: { retryable: true }, batches: 1, points: 0, published: false });
   expect(interrupted.chunk_count).toBe(2);
   expect(await engine.fail(attempt, 'KB_LOCK_LOST', true)).toBe(true);
   await runBuild(build, indexer);
   expect(new Set(lockCalls()).size).toBe(2);
   expect(await latest(id)).toMatchObject({ id: build.id, published: true, status: 'ready' });
   expect(index.points.size).toBe(2);
  } finally { calls.mockRestore(); }
 }, 30_000);
 it('RAG ownership: an acknowledged keyword write is retried by the same point ID after disconnect',async()=>{
  const {scope}=await fixture();
  const settings={...config,rag:{...config.rag,embeddingBatchSize:1,indexingConcurrency:1,embeddingMaxRetries:0}};
  const service=new TextIngestionService(pool,settings);
  const source=await service.create(scope,{source_type:'MANUAL_INPUT',raw_content:'# First\nkeywordreceipt first.\n\n# Second\nkeywordreceipt second.'},randomUUID());
  const {current_task_id:taskId}=(await root.query<{current_task_id:string}>(
   'SELECT current_task_id FROM text_ingestion_jobs WHERE id=$1',[source.id])).rows[0]!;
  const key='kb:text:'+source.id;
  const observed=vi.spyOn(pg.Client.prototype,'query');
  const sent:string[]=[];
  const jobs=new TextIngestionJobs(wp,workerConfig,{index:snapshot=>{
   const keyword=requireIndexKind(factory(snapshot),'keyword');
   const upsert:KeywordIndex['upsert']=async(points,options)=>{
    sent.push(...points.map(point=>point.id));
    await keyword.upsert(points,options);
    if(sent.length===1){
     const call=observed.mock.calls.findIndex(([sql,values])=>
      typeof sql==='string'&&sql.startsWith('SELECT pg_advisory_lock')&&Array.isArray(values)&&values[0]===key);
     await disconnectFixtureSession(observed.mock.contexts[call] as pg.Client|undefined);
    }
   };
   return {...keyword,upsert};
  }});
  const worker=createTestTaskEngine(wp, 120_000, { textIngestion: jobs });
  const query=()=>queries.query(scope,{query:'keywordreceipt',sourceType:'file',documentKey:source.id});
  try{
   const attempt=await claimTask(taskId);
   await expect(worker.executeAndFollowHandoff(attempt)).rejects.toMatchObject({code:'KB_LOCK_LOST'});
   expect(sent).toHaveLength(1);
   expect((await root.query(`SELECT b.published,c.index_status FROM kb_document_keyword_builds b
    JOIN kb_document_keyword_chunks c ON c.build_id=b.id WHERE b.source_id=$1 ORDER BY c.ordinal`,[source.id])).rows)
    .toEqual([{published:false,index_status:'pending'},{published:false,index_status:'pending'}]);
   expect((await query()).results).toEqual([]);
   expect(await worker.fail(attempt,'KB_LOCK_LOST',true)).toBe(true);
   expect(await worker.executeAndFollowHandoff(await claimTask(taskId))).toBe(true);
   expect(sent).toHaveLength(3);
   expect(sent[1]).toBe(sent[0]);
   expect(new Set(sent).size).toBe(2);
   await vi.waitFor(async()=>expect((await query()).results).toHaveLength(2),{timeout:5000});
  }finally{observed.mockRestore();await jobs.close();}
 },20_000);
 it('RAG ownership: lock session loss rolls back an uncommitted publication',async()=>{
  const f=await create('publication fence evidence');
  const id=f.contentAsset.contentAssetId,build=await latest(id);
  const index=mockKnowledgeIndex();
  const worker=new ContentAssetIndexJobs(wp,workerConfig,{...deps,index:()=>index});
  const originalQuery=pg.Client.prototype.query;
  const lockSessions=new WeakSet<pg.Client>();
  let interrupted=false;
  const spy=vi.spyOn(pg.Client.prototype,'query').mockImplementation(function(this:pg.Client,...args:unknown[]){
   const [sql,values]=args;
   if(typeof sql==='string'&&sql.startsWith('SELECT pg_advisory_lock')&&Array.isArray(values)&&values[0]==='kb:content_asset:'+id)lockSessions.add(this);
   const result=Reflect.apply(originalQuery,this,args);
   if(!lockSessions.has(this)||typeof sql!=='string'||!sql.startsWith('UPDATE kb_content_asset_hybrid_builds SET published=true')
    ||!Array.isArray(values)||values[0]!==build.id)return result;
   return Promise.resolve(result).then(async value=>{
    await disconnectFixtureSession(this);
    interrupted=true;
    return value;
   });
  } as typeof originalQuery);
  try{
   const attempt=await claimTask(build.task_id);
   await expect(worker.execute(attempt)).rejects.toMatchObject({code:'KB_LOCK_LOST'});
   expect(interrupted).toBe(true);
   expect(await latest(id)).toMatchObject({published:false,status:'indexing'});
   expect(index.points.size).toBe(1);
  }finally{spy.mockRestore();}
 });
 it('RAG ownership: lease cancellation interrupts a wait for the source lock',async()=>{
  const f=await create('blocked source evidence');
  const id=f.contentAsset.contentAssetId,build=await latest(id),attempt=await claimTask(build.task_id);
  const controller=new AbortController();
  attempt.signal=controller.signal;
  const lockKey='kb:content_asset:'+id;
  const held=await wp.connect();
  const unused=vi.fn(()=>mockKnowledgeIndex());
  const worker=new ContentAssetIndexJobs(wp,workerConfig,{...deps,index:unused});
  let running:Promise<unknown>|undefined;
  try{
   const pid=(await held.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
   await held.query('SELECT pg_advisory_lock(hashtextextended($1,0))',[lockKey]);
   running=worker.execute(attempt).catch((error:unknown)=>error);
   await vi.waitFor(async()=>{
    const {rows:[state]}=await root.query<{waiting:boolean}>(`SELECT EXISTS(
     SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND $1::int=ANY(pg_blocking_pids(pid))
    ) AS waiting`,[pid]);
    expect(state?.waiting).toBe(true);
   },{interval:10,timeout:2000});
   controller.abort();
   expect(await running).toMatchObject({code:'KB_LEASE_LOST'});
   expect(unused).not.toHaveBeenCalled();
   expect(await latest(id)).toMatchObject({published:false,planned:false});
  }finally{
   await held.query('SELECT pg_advisory_unlock(hashtextextended($1,0))',[lockKey]);
   held.release();
   await running;
  }
 });
 it('recovers a remote success before PG acknowledgement with the same IDs and fenced lease',async()=>{
  const f=await create();const b=await latest(f.contentAsset.contentAssetId);const a=await engine.claim(b.task_id,randomUUID());let sabotaged=false;
  const flaky=new KnowledgeIndexJobs(wp,workerConfig,{...deps,index:snapshot=>{const real=requireIndexKind(factory(snapshot),'hybrid');return {kind:'hybrid',ensureReady:()=>real.ensureReady(),upsert:async rows=>{await real.upsert(rows);if(!sabotaged){sabotaged=true;await root.query("UPDATE tasks SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1",[a!.task.id]);}},search:(...args)=>real.search(...args),searchKeyword:(...args)=>real.searchKeyword(...args),hybridSearch:(...args)=>real.hybridSearch(...args),deletePoints:ids=>real.deletePoints(ids),close:()=>real.close()};}});
  await expect(flaky.executeBuild(b.id,a!,'content_asset')).rejects.toThrow('KB_LEASE_LOST');
  expect((await queries.query(f.scope,{query:'MVCC',documentKey:f.contentAsset.contentAssetId})).results).toEqual([]);
  const ids=(await root.query('SELECT point_id FROM kb_content_asset_hybrid_chunks WHERE build_id=$1',[b.id])).rows;
  await root.query("UPDATE tasks SET state='retry_scheduled',version=version+1,lease_owner=NULL,lease_until=NULL,available_at=now() WHERE id=$1",[b.task_id]);
  await runContentAsset(f.contentAsset.contentAssetId);expect((await root.query('SELECT point_id FROM kb_content_asset_hybrid_chunks WHERE build_id=$1',[b.id])).rows).toEqual(ids);
  expect((await queries.query(f.scope,{query:'MVCC',mode:'keyword',documentKey:f.contentAsset.contentAssetId})).results.length).toBeGreaterThan(0);
 });
 it('does not let an old task publish or overwrite a replacement build with the same body revision',async()=>{
  const f=await create();const b=await latest(f.contentAsset.contentAssetId);const a=await engine.claim(b.task_id,randomUUID());const taskId=randomUUID(),inputId=randomUUID();let replaced=false;
  const runner=new KnowledgeIndexJobs(wp,workerConfig,{...deps,index:snapshot=>{const real=requireIndexKind(factory(snapshot),'hybrid');return {kind:'hybrid',ensureReady:()=>real.ensureReady(),upsert:async rows=>{await real.upsert(rows);if(!replaced){replaced=true;await root.query('INSERT INTO task_inputs(id,user_id,body) VALUES($1,$2,$3)',[inputId,f.scope.userId,JSON.stringify({buildId:b.id})]);await root.query("INSERT INTO tasks(trace_id,id,user_id,kind,queue,input_id,state) VALUES(gen_random_uuid()::text,$1,$2,'kb.content-asset-index','indexing',$3,'queued')",[taskId,f.scope.userId,inputId]);await root.query('UPDATE kb_content_asset_hybrid_builds SET task_id=$2 WHERE id=$1',[b.id,taskId]);}},search:(...args)=>real.search(...args),searchKeyword:(...args)=>real.searchKeyword(...args),hybridSearch:(...args)=>real.hybridSearch(...args),deletePoints:ids=>real.deletePoints(ids),close:()=>real.close()};}});
  await expect(runner.executeBuild(b.id,a!,'content_asset')).rejects.toThrow('KB_SOURCE_SUPERSEDED');
  const current=(await root.query('SELECT task_id,status,published FROM kb_content_asset_hybrid_builds WHERE id=$1',[b.id])).rows[0];expect(current).toEqual({task_id:taskId,status:'indexing',published:false});
  await runContentAsset(f.contentAsset.contentAssetId);expect((await queries.query(f.scope,{query:'MVCC',mode:'keyword',documentKey:f.contentAsset.contentAssetId})).results.length).toBeGreaterThan(0);
 });
 it('fuses English keyword and dense recall over Chinese analyzer chunks in the query service',async()=>{
  const f=await create('经济发展 economic 经济学数据与政策分析。');await runContentAsset(f.contentAsset.contentAssetId);
  const result=await queries.query(f.scope,{query:'economic',mode:'hybrid',documentKey:f.contentAsset.contentAssetId});
  expect(result.results.length).toBeGreaterThan(0);
  if(process.env.TEST_MILVUS_ADDRESS)expect(Number(result.results[0]!.rrfScore)).toBeGreaterThan(1/61+0.001);
 });
 it.skipIf(!process.env.TEST_MILVUS_ADDRESS)('preserves stable point IDs across layouts and retires the superseded copy only',async()=>{
  const f=await create('跨集合稳定 ID 和 MVCC。'),assetId=f.contentAsset.contentAssetId;
  const prior=await latest(assetId);
  const priorSnapshot={...prior.snapshot,indexLayout:undefined,assetMetadata:undefined,pointIdentityHash:undefined,configHash:prior.snapshot.pointIdentityHash!,
   target:{...prior.snapshot.target,collection:config.kb.contentAssetCollection+'_account_v1'}};
  const legacyId=uuidFor(JSON.stringify(['content_asset',assetId,prior.source_revision,priorSnapshot.configHash]));
  await root.query('UPDATE kb_content_asset_hybrid_builds SET id=$4,config_hash=$2,snapshot=$3 WHERE id=$1',
   [prior.id,priorSnapshot.configHash,JSON.stringify(priorSnapshot),legacyId]);
  await root.query('UPDATE task_inputs SET body=$2 WHERE id=(SELECT input_id FROM tasks WHERE id=$1)',[prior.task_id,JSON.stringify({buildId:legacyId})]);
  const legacy=await runContentAsset(assetId);
  const settings={...config,kb:{...config.kb,indexLayout:'sparse-v1' as const}};
  const workerSettings={...workerConfig,kb:{...workerConfig.kb,indexLayout:'sparse-v1' as const}};
  const tx=await pool.connect();
  let scheduled:KbBuild|undefined;
  try{
   await tx.query('BEGIN');
   scheduled=await new ContentAssetIndexService(pool,settings).schedule(tx,f.scope,assetId);
   await tx.query('COMMIT');
  }catch(error){await tx.query('ROLLBACK');throw error;}finally{tx.release();}
  expect(scheduled?.id).not.toBe(legacy.id);
  const rebuilt=await runBuild(scheduled!,new ContentAssetIndexJobs(wp,workerSettings));
  expect(rebuilt.source_revision).toBe(legacy.source_revision);
  expect(rebuilt.config_hash).not.toBe(legacy.config_hash);
  const pointFor=async (buildId:string)=>(await root.query<{point_id:string}>(
   'SELECT point_id FROM kb_content_asset_hybrid_chunks WHERE build_id=$1',[buildId],
  )).rows[0]!.point_id;
  const point=await pointFor(legacy.id);
  expect(await pointFor(rebuilt.id)).toBe(point);
  const client=createMilvusClient(config.milvus);
  try{
   await client.connectPromise;
   const counts=[];
   for(const build of [legacy,rebuilt]){
    const key=build.snapshot.assetMetadata?'chunk_id':'id';
    const result=await client.query({collection_name:build.snapshot.target.collection,filter:`${key} == ${JSON.stringify(point)}`,output_fields:[key],
     consistency_level:'Strong' as unknown as ConsistencyLevelEnum});
    expect(result.status.error_code).toBe('Success');
    counts.push(result.data.length);
   }
   expect(counts).toEqual([0,1]);
   expect((await root.query('SELECT published,cleanup_status FROM kb_content_asset_hybrid_builds WHERE id=$1',[legacy.id])).rows[0])
    .toEqual({published:false,cleanup_status:'ready'});
  }finally{await client.closeConnection();}
 });
 it.skipIf(!process.env.TEST_MILVUS_ADDRESS)('recalls textless assets alongside either document keyword layout with real Milvus',async()=>{
  const samples=[
   {body:'PostgreSQL 数据库事务采用 MVCC 管理并发版本。',query:'数据库事务'},
   {body:'The distributed workers were running isolated concurrent tasks.',query:'worker isolation'},
   {body:'向量检索使用 HNSW 索引，比较 recall latency 与吞吐。',query:'HNSW 索引'},
   {body:'跨区域数据恢复 archive replication failover 可以恢复可用性。',query:'replication'},
   {body:'Observability records tracing and PostgreSQL write performance.',query:'Observability tracing'},
  ];
  const distractors=[
   'PostgreSQL 版本升级记录与配置说明。',
   'The distributed workers schedule tasks and send daily notifications.',
   '检索和缓存涉及请求排队与容量管理。',
   '跨区域网络路由正常，备份测试报告已完成。',
   'Performance metrics measure the database write latency and response times.',
  ];
  const embedding={
   model:config.rag.embeddingModel,dimensions:1024,
   embed:async (texts:string[])=>texts.map(text=>{
    // Stable relevance signals keep random point IDs from breaking dense score ties
    // between labeled hits. The sparse branch still uses real analyzer/recall.
    const label=samples.findIndex(sample=>text.includes(sample.body)||text.startsWith(sample.query));
    const vector=Array<number>(1024).fill(0);
    vector[label<0?samples.length:label]=1;
    return vector;
   }),
  };
  const fixtures=await Promise.all((['bm25','sparse-v1'] as const).map(async indexLayout=>{
   const settings={...config,kb:{...config.kb,indexLayout}},workerSettings={...workerConfig,kb:{...workerConfig.kb,indexLayout}};
   const f=await fixture(),sourceAssets=new ContentAssetService(pool,settings.appTokenSecret!,settings);
   const buildJobs=new ContentAssetIndexJobs(wp,workerSettings,{embedding:()=>embedding});
   const ids=[];
   for(const body of [...samples.map(sample=>sample.body),...distractors]){
    const asset=await sourceAssets.createContentAsset(f.scope,{sourceKind:'home_upload',title:'Search comparison',parts:{raw:body}},randomUUID());
    await runContentAsset(asset.contentAssetId,buildJobs);
    ids.push(asset.contentAssetId);
   }
   const text=await new TextIngestionService(pool,settings).create(f.scope,{source_type:'MANUAL_INPUT',raw_content:samples[2]!.body},randomUUID());
   const task=(await root.query('SELECT current_task_id FROM text_ingestion_jobs WHERE id=$1',[text.id])).rows[0].current_task_id;
   const a=await engine.claim(task,randomUUID());
   const r=await new TextIngestionJobs(wp,workerSettings).execute(a!);
   if(typeof r==='boolean')throw new Error('EXPECTED_TASK_COMPLETION');
   expect(await engine.finish(a!,r.digest,r.bytes,r.apply)).toBe(true);
   return {indexLayout,settings,f,ids,text,q:new RagQueryService(pool,settings,{embedding})};
  }));
  const sparse=fixtures[1]!,client=createMilvusClient(sparse.settings.milvus);
  try{
   await client.connectPromise;
   for(const sourceType of ['content_asset','file'] as const){
    const snapshot=snapshotForSource(sparse.settings,sourceType,'markdown');
    const {schema}=await client.describeCollection({collection_name:snapshot.target.collection});
    expect(schema.fields.map(f=>f.name).sort()).toEqual((sourceType==='content_asset'?['chunk_id','source_id','user_id','asset_kind','created_at','updated_at','build_id','sparse_vector','dense_vector']:['id','index_status','source_id','source_type','sparse_vector','user_id','workspace_id']).sort());
    expect(schema.enable_dynamic_field).toBe(false);
    expect(schema.functions??[]).toHaveLength(0);
   }
   for(const mode of ['keyword','hybrid'] as const){
    const metrics=[];
    for(const {indexLayout,f,ids,q,text} of fixtures){
     const ranks:number[]=[];
     for(const [i,{query,body}] of samples.entries()){
      const {results}=await q.query(f.scope,{query,mode,topK:3});
      const rank=results.findIndex(hit=>hit.documentKey===ids[i]);
      if(rank>=0){
       expect(results[rank]!.content).toBe(body);
       if(mode==='hybrid')expect(Number(results[rank]!.rrfScore)).toBeGreaterThan(1/(config.milvus.rrfK+1));
      }
      ranks.push(rank);
     }
     const recall=ranks.filter(rank=>rank>=0).length/ranks.length;
     const ndcg=ranks.reduce((score,rank)=>rank<0?score:score+1/Math.log2(rank+2),0)/ranks.length;
     const textResult=await q.query(f.scope,{query:'HNSW 索引',sourceType:'file',mode:'keyword',topK:1,documentKey:text.id});
     expect(textResult.results[0]?.content).toBe(samples[2]!.body);
     expect((await q.query(f.scope,{query:'zzmissedtermzz',mode:'keyword'})).results).toEqual([]);
     expect((await q.query(f.scope,{query:'!!!',mode:'keyword'})).results).toEqual([]);
     expect((await q.query(fixtures.find(other=>other.f!==f)!.f.scope,{query:'HNSW',mode,documentKey:ids[2]})).results).toEqual([]);
     metrics.push({indexLayout,recall,ndcg,ranks});
    }
    console.log(JSON.stringify({benchmark:'search-recall',mode,metrics}));
    expect(metrics[1]!.recall).toBe(1);
    expect(metrics[1]!.recall).toBeGreaterThanOrEqual(metrics[0]!.recall);
    expect(metrics[1]!.ndcg).toBeGreaterThanOrEqual(metrics[0]!.ndcg);
   }
  }finally{await Promise.all([client.closeConnection(),...fixtures.map(({q})=>q.close())]);}
 },180_000);
 it('real Milvus schema contains no dense field in document collection, while contentAsset uses FP16/1024',async()=>{
  if(!process.env.TEST_MILVUS_ADDRESS)return;
  const c=createMilvusClient(config.milvus);
  try{await c.connectPromise;const doc=await c.describeCollection({collection_name:config.kb.documentCollection});expect(doc.schema.fields.some(f=>f.name==='dense_vector')).toBe(false);const contentAsset=await c.describeCollection({collection_name:snapshotForSource(config,'content_asset','markdown').target.collection});expect(contentAsset.schema.fields.some(f=>f.name==='workspace_id')).toBe(false);const dense=contentAsset.schema.fields.find(f=>f.name==='dense_vector')!;expect([DataType.Float16Vector,'Float16Vector']).toContain(dense.data_type);expect(dense.type_params.find(p=>p.key==='dim')!.value).toBe('1024');}finally{await c.closeConnection();}
 });
});
async function transactionForSchedule(f:Awaited<ReturnType<typeof create>>){const tx=await pool.connect();try{await tx.query('BEGIN');await indexing.schedule(tx,f.scope,f.contentAsset.contentAssetId);await tx.query('COMMIT');}finally{tx.release();}}
