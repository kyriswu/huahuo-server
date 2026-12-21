import { createTestTaskEngine } from '../support/task-engine.js';
import { randomUUID } from 'node:crypto';
import { mkdtemp,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { Readable } from 'node:stream';
import { setTimeout as wait } from 'node:timers/promises';
import type pg from 'pg';
import { afterAll,beforeAll,describe,expect,it,vi } from 'vitest';
import { createTaskWorkers } from '../../src/apps/worker.js';
import { type AppConfig } from '../../src/config/config.js';
import { createMilvusClient } from '../../src/integrations/search-index/milvus.js';
import { MULTI_ANALYZER_PARAMS } from '../../src/integrations/search-index/milvus-schema.js';
import { digest } from '../../src/lib/crypto.js';
import { requireIndexKind } from '../../src/lib/search-index/factory.js';
import { ContentAssetService } from '../../src/modules/content-assets/service.js';
import { transaction } from '../../src/modules/identity/store.js';
import { ContentAssetIndexJobs } from '../../src/modules/ingestion/jobs.js';
import { PgLexicalDictionary } from '../../src/modules/kb/lexical-dictionary.js';
import { knowledgeIndex,snapshotForSource } from '../../src/modules/kb/profile.js';
import { RagQueryService } from '../../src/modules/rag/query-service.js';
import { RagIngestionRepository } from '../../src/modules/rag/repository.js';
import { storageFor } from '../../src/modules/storage/port.js';
import { QueuePublisher } from '../../src/modules/tasks/publisher.js';
import { createTaskScheduler } from '../../src/apps/task-workflows.js';
import { TextIngestionJobs } from '../../src/modules/text-ingestion/jobs.js';
import { TextIngestionService } from '../../src/modules/text-ingestion/service.js';
import { poolFor } from '../../src/plugins/dependencies.js';
import { fixtureScopeHeaders,insertFixtureSession,insertFixtureUser } from './jwt-fixture.js';
import { acceptanceConfig,fixtureVector,percentile } from '../support/rag-acceptance-fixtures.js';
import { launchReplica,localRequest,openLoad,type Reply } from '../support/rag-acceptance-load.js';
import { qualityCorpus,qualityQuestions } from '../support/rag-acceptance-corpus.js';

type Replica=Awaited<ReturnType<typeof launchReplica>>;
type SearchReply={results:{documentKey?:string;ownerRef?:{id:string};partRevisionId?:string;revisionId?:string;content?:string}[]};
const corpusToken='scaleledger';
const repeatedBody=(corpusToken+' fixture evidence\n').repeat(10);
const syntheticId=(kind:number,n:number)=>`${kind}0000000-0000-4000-8000-${n.toString(16).padStart(12,'0')}`;
const report=(benchmark:string,data:Record<string,unknown>)=>console.log(JSON.stringify({benchmark,...data}));
const assetEndpoint='/api/v1/kb/content-assets/query',docEndpoint='/api/v1/kb/documents/query',listEndpoint='/api/v1/content-assets/search';

describe.skipIf(process.env.TEST_RAG_ACCEPTANCE!=='true')('isolated RAG release acceptance',()=>{
 let storage:string,prefix:string,settings:AppConfig,worker:AppConfig,schedulerSettings:AppConfig;
 let root:pg.Pool,api:pg.Pool,work:pg.Pool,engine:ReturnType<typeof createTestTaskEngine>;
 beforeAll(async()=>{
  storage=await mkdtemp(join(tmpdir(),'rag-acceptance-'));
  prefix='rag-acceptance-'+randomUUID();
  settings=acceptanceConfig('api-server',storage,prefix);
  worker=acceptanceConfig('worker',storage,prefix);
  schedulerSettings=acceptanceConfig('scheduler',storage,prefix);
  root=poolFor(acceptanceConfig('migrate',storage,prefix));api=poolFor(settings);work=poolFor(worker);
  engine=createTestTaskEngine(work, 120_000);
  await root.query(`UPDATE runtime_configuration SET "values"="values"||'{"features.contentAssetIndexing":true}'::jsonb,revision=revision+1`);
 });
 afterAll(async()=>{
  await Promise.allSettled([root?.end(),api?.end(),work?.end()]);
  if(storage)await rm(storage,{recursive:true,force:true,maxRetries:3});
 });
 async function tenant(){
  const userId=await insertFixtureUser(root),sessionId=randomUUID(),workspaceId=randomUUID();
  const token=await insertFixtureSession(root,userId,sessionId);
  await root.query("INSERT INTO workspaces(id,user_id,display_name,is_default,bootstrap_receipt_id) VALUES($1,$2,'Acceptance',true,$3)",
   [workspaceId,userId,randomUUID()]);
  return {scope:{userId,sessionId,workspaceId,traceId:randomUUID()},headers:fixtureScopeHeaders(token)};
 }
 async function claim(taskId:string){
  return vi.waitFor(async()=>{const attempt=await engine.claim(taskId,randomUUID());expect(attempt).toBeTruthy();return attempt!;},{timeout:8000});
 }
 const embedding=()=>({model:settings.rag.embeddingModel,dimensions:1024,embed:async(texts:string[])=>texts.map(fixtureVector)});
 async function asset(f:Awaited<ReturnType<typeof tenant>>,title:string,raw:string){
  const repo=new ContentAssetService(api,settings.appTokenSecret!,settings);
  const saved=await repo.createContentAsset(f.scope,{sourceKind:'home_upload',title,parts:{raw}},randomUUID());
  const {task_id}=(await root.query<{task_id:string}>('SELECT task_id FROM kb_content_asset_hybrid_builds WHERE source_id=$1',[saved.contentAssetId])).rows[0]!;
  const jobs=new ContentAssetIndexJobs(work,worker,{embedding});
  try{
   const attempt=await claim(task_id),result=await jobs.execute(attempt);
   expect(await engine.finish(attempt,result.digest,result.bytes)).toBe(true);
  }finally{await jobs.close();}
  return saved;
 }
 async function text(f:Awaited<ReturnType<typeof tenant>>,raw:string,cfg=settings,wCfg=worker){
  const saved=await new TextIngestionService(api,cfg).create(f.scope,{source_type:'MANUAL_INPUT',raw_content:raw},randomUUID());
  const {current_task_id}=(await root.query<{current_task_id:string}>('SELECT current_task_id FROM text_ingestion_jobs WHERE id=$1',[saved.id])).rows[0]!;
  const jobs=new TextIngestionJobs(work,wCfg);
  try{
   const attempt=await claim(current_task_id),result=await jobs.execute(attempt);
   if(typeof result==='boolean')throw new Error('EXPECTED_TASK_COMPLETION');
   expect(await engine.finish(attempt,result.digest,result.bytes,result.apply)).toBe(true);
  }finally{await jobs.close();}
  return saved.id;
 }

 it('measures labeled holdout evidence and no-answer behavior on each retrieval surface',async()=>{
  const f=await tenant(),foreign=await tenant();
  const labels=new Map<string,string>(),bodies=new Map<string,string>();
  for(const source of qualityCorpus){
   const saved=await asset(f,source.title,source.body);
   labels.set(source.id,saved.contentAssetId);bodies.set(saved.contentAssetId,saved.parts.raw!.contentMarkdown);
  }
  await asset(foreign,'Foreign document','青桐港 质检 星桥发票 K81Z');
  const rag=new RagQueryService(api,settings,{embedding:embedding()}),assets=new ContentAssetService(api,settings.appTokenSecret!,settings,rag);
  type Answer={id:string;content?:string;start?:number;end?:number};
  type ScoredCase={group:string;subset:string;rank:number;count:number;distinct:number;answered:boolean;elapsed:number};
  const score=async(name:string,values:Map<string,string>,canonical:Map<string,string>,read:(query:string)=>Promise<Answer[]>,document=false)=>{
   const cases:ScoredCase[]=[];
   for(const q of qualityQuestions){
    if(document&&q.group==='title')continue;
    const started=performance.now(),results=await read(q.query),elapsed=performance.now()-started;
    for(const hit of results){
     expect(canonical.has(hit.id)).toBe(true);
     if(hit.content!==undefined)expect(hit.content).toBe(canonical.get(hit.id)!.slice(hit.start,hit.end));
    }
    const rank=q.id===null?-1:results.findIndex(hit=>hit.id===values.get(q.id!)&&
     (hit.content===undefined||hit.content.includes(q.span??'')));
    cases.push({group:q.group,subset:q.subset,rank:rank+1,count:results.length,distinct:new Set(results.map(hit=>hit.id)).size,
     answered:q.id!==null,elapsed:Math.round(elapsed*10)/10});
   }
   const assess=(xs:typeof cases)=>{
    const answer=xs.filter(x=>x.answered),none=xs.filter(x=>!x.answered),hits=answer.filter(x=>x.rank);
    return {n:xs.length,answerable:answer.length,recallAt3:hits.length/Math.max(1,answer.length),
     mrr:hits.reduce((n,x)=>n+1/x.rank,0)/Math.max(1,answer.length),
     ndcgAt3:hits.reduce((n,x)=>n+1/Math.log2(x.rank+1),0)/Math.max(1,answer.length),
     emptyRate:xs.filter(x=>!x.count).length/xs.length,falseAnswers:none.filter(x=>x.count).length,noAnswerCases:none.length,
     meanDistinct:xs.reduce((n,x)=>n+x.distinct,0)/xs.length,firstEvidenceP50:percentile(hits.map(x=>x.elapsed),0.5)};
   };
   report('rag-quality',{surface:name,...assess(cases),holdout:assess(cases.filter(c=>c.subset==='holdout')),cases});
   expect(cases.find(entry=>entry.group==='chinese')?.rank).toBeGreaterThan(0);
   expect(cases.find(entry=>entry.group==='mixed')?.rank).toBeGreaterThan(0);
   if(name.includes('keyword'))expect(cases.find(x=>!x.answered)?.count).toBe(0);
  };
  try{
   for(const mode of ['keyword','hybrid'] as const){
    await score('rag-asset-'+mode,labels,bodies,async query=>(await rag.query(f.scope,{query,mode,topK:3})).results.map(hit=>({
     id:String(hit.documentKey),content:String(hit.content),start:Number(hit.sourceStart),end:Number(hit.sourceEnd),
    })));
    await score('asset-list-'+mode,labels,bodies,async query=>(await assets.search(f.scope,{query,mode,limit:3})).results.map(hit=>({id:hit.ownerRef.id})));
   }
   for(const indexLayout of ['bm25','sparse-v1'] as const){
    const df=await tenant(),cfg={...settings,kb:{...settings.kb,indexLayout}},wCfg={...worker,kb:{...worker.kb,indexLayout}};
    const docLabels=new Map<string,string>(),pages=new Map<string,string>();
    for(const source of qualityCorpus){
     const id=await text(df,source.body,cfg,wCfg);docLabels.set(source.id,id);
     pages.set(id,(await root.query<{raw_content:string}>('SELECT raw_content FROM text_ingestion_jobs WHERE id=$1',[id])).rows[0]!.raw_content);
    }
    const reader=new RagQueryService(api,cfg);
    try{await score('document-keyword-'+indexLayout,docLabels,pages,async query=>(await reader.query(df.scope,{
     query,sourceType:'file',topK:3,
    })).results.map(hit=>({id:String(hit.documentKey),content:String(hit.content),start:Number(hit.sourceStart),end:Number(hit.sourceEnd)})),true);}
    finally{await reader.close();}
   }
  }finally{await rag.close();}
 },180_000);

 async function scaleBatch(f:Awaited<ReturnType<typeof tenant>>,start:number,end:number,client:ReturnType<typeof createMilvusClient>,term:number){
  const snap=snapshotForSource(settings,'text','markdown'),{userId,workspaceId}=f.scope;
  const line=repeatedBody.length/10,bodyHash=digest(repeatedBody),chunkHash=digest(repeatedBody.slice(0,line));
  for(let offset=start;offset<end;offset+=200){
   const docs=Array.from({length:Math.min(200,end-offset)},(_,i)=>{
    const n=offset+i;return {n,id:syntheticId(1,n),task:syntheticId(2,n),build:syntheticId(3,n)};
   });
   await transaction(root,async tx=>{
    const batch=JSON.stringify(docs);
    await tx.query(`INSERT INTO text_ingestion_jobs(id,source_type,raw_content,ingest_status,created_by,workspace_id,current_task_id,content_hash)
     SELECT id,'MANUAL_INPUT',$1,'success',$2,$3,task,$4 FROM jsonb_to_recordset($5::jsonb) AS x(id uuid,task uuid)`,[repeatedBody,userId,workspaceId,bodyHash,batch]);
    await tx.query(`INSERT INTO kb_document_keyword_builds(id,source_type,source_id,source_revision,user_id,workspace_id,task_id,content_hash,config_hash,snapshot,status,published,planned,chunk_count)
     SELECT build,'text',id,$3,$1,$2,task,$3,$4,$5::jsonb,'ready',true,true,10
     FROM jsonb_to_recordset($6::jsonb) AS x(id uuid,task uuid,build uuid)`,[userId,workspaceId,bodyHash,snap.configHash,JSON.stringify(snap),batch]);
    await tx.query(`INSERT INTO kb_document_keyword_chunks(build_id,ordinal,point_id,source_start,source_end,content_hash,char_count,index_status)
     SELECT build,ordinal,'scale-'||n||'-'||ordinal,ordinal*$1,(ordinal+1)*$1,$2,$1,'ready'
     FROM jsonb_to_recordset($3::jsonb) AS x(n integer,build uuid) CROSS JOIN generate_series(0,9) ordinal`,[line,chunkHash,batch]);
   });
   const rows=docs.flatMap(doc=>Array.from({length:10},(_,ordinal)=>({id:`scale-${doc.n}-${ordinal}`,source_id:doc.id,source_type:'text',
    user_id:userId,workspace_id:workspaceId,index_status:'ready',sparse_vector:{[term]:1}})));
   for(let i=0;i<rows.length;i+=500){
    const batch=rows.slice(i,i+500);
    const result=await client.insert({collection_name:snap.target.collection,data:batch,timeout:20_000});
    expect(String(result.status.error_code)).toBe('Success');
    expect(Number(result.insert_cnt)).toBe(batch.length);
   }
  }
 }

 async function largeFile(f:Awaited<ReturnType<typeof tenant>>){
  const doc=await new RagIngestionRepository(api,settings).create(f.scope,{ossUrl:'https://fixture.test/rag-load.md',
   fileName:'rag-load.md',mimeType:'text/markdown',idempotencyKey:randomUUID()});
  const id=doc.documentVersionId,key=`acceptance-${id}.md`,evidence='bigragneedle exact evidence';
  const content=evidence+'\n'+'x'.repeat(15*1024*1024),bytes=Buffer.from(content),hash=digest(content);
  await storageFor(settings).put(key,Readable.from([bytes]),'text/markdown',bytes.length);
  const snap=snapshotForSource(settings,'file','markdown'),buildId=randomUUID(),pointId='big-'+id;
  await transaction(root,async tx=>{
   await tx.query("UPDATE rag_ingestion_versions SET status='SUCCEEDED',current_stage='SUCCEEDED',active=true,canonical_content_uri=$2,content_hash=$3 WHERE id=$1",
    [id,key,hash]);
   await tx.query(`INSERT INTO kb_document_keyword_builds(id,source_type,source_id,source_revision,user_id,workspace_id,task_id,
     content_hash,config_hash,snapshot,status,published,planned,chunk_count) VALUES($1,'file',$2,$3,$4,$5,$6,$3,$7,$8,'ready',true,true,1)`,
   [buildId,id,hash,f.scope.userId,f.scope.workspaceId,doc.jobId,snap.configHash,JSON.stringify(snap)]);
   await tx.query(`INSERT INTO kb_document_keyword_chunks(build_id,ordinal,point_id,source_start,source_end,content_hash,char_count,index_status)
     VALUES($1,0,$2,0,$3,$4,$3,'ready')`,[buildId,pointId,evidence.length,digest(evidence)]);
  });
  const index=requireIndexKind(knowledgeIndex(worker,snap,undefined,work),'keyword');
  try{await index.upsert([{id:pointId,sourceId:id,sourceType:'file',userId:f.scope.userId,workspaceId:f.scope.workspaceId,content:evidence}]);}
  finally{await index.close();}
  return {id,evidence,bytes:bytes.length};
 }

 it('measures two API processes at fixed arrival rates with real queue writes, saturation and recovery',async()=>{
  const [hot,quiet,docs,writer]=await Promise.all([tenant(),tenant(),tenant(),tenant()]);
  const folder=await new ContentAssetService(api,settings.appTokenSecret!,settings).createFolder(hot.scope,{displayName:'Benchmark folder'},randomUUID());
  const anchor=await asset(hot,'Hot fixture','steadyhot read evidence');
  const [quietAsset,doc]=await Promise.all([asset(quiet,'Quiet fixture','steadyquiet read evidence'),text(docs,'steadyfile saved text')]);
  const large=await largeFile(docs);
  const moved=await new ContentAssetService(api,settings.appTokenSecret!,settings).updateContentAsset(hot.scope,anchor.contentAssetId,
   {folderId:folder.folderId},anchor.etag,randomUUID());
  expect(moved.contentAssetId).toBe(anchor.contentAssetId);
  const replicas:Replica[]=[];
  const schedulerPool=poolFor(schedulerSettings),publisher=new QueuePublisher(schedulerSettings);
  const schedulers=[createTaskScheduler(schedulerPool,publisher),createTaskScheduler(schedulerPool,publisher)];
  let workers:ReturnType<typeof createTaskWorkers>|undefined,dispatch:Promise<void>|undefined,recovered:Promise<void>|undefined;
  let finished=false,backgroundError:unknown;
  const publishLags:number[]=[];
  let maxDueAgeMs=0,confirmedLossMs:number|null=null;
  type AssetView={contentAssetId:string;etag:string;contentAssetRevisionId:string};
  const writeHeaders=(who:typeof writer,etag?:string)=>({...who.headers,'idempotency-key':randomUUID(),...(etag?{'if-match':etag}:{})});
  const find=async(replica:Replica,who:typeof writer,id:string,word:string)=>
   localRequest<SearchReply>(replica.url,assetEndpoint,who.headers,{query:word,documentKey:id,mode:'keyword',topK:1});
  const visible=async(id:string,word:string,revisionId:string)=>{
   await vi.waitFor(async()=>{
    const hit=(await find(replicas[0]!,writer,id,word)).data?.results[0];
    expect(hit).toMatchObject({documentKey:id,revisionId});
   },{interval:100,timeout:20_000});
  };
  const createWrite=async (word:string,replica=replicas[0]!)=>{
   const reply=await localRequest<AssetView>(replica.url,'/api/v1/content-assets',writeHeaders(writer),{sourceKind:'home_upload',title:'RAG acceptance write',parts:{raw:word+' canonical body'}});
   expect(reply.status,reply.code).toBe(200);return reply.data!;
  };
  const samples={
   quiet:{id:quietAsset.contentAssetId,word:'steadyquiet',headers:quiet.headers,path:assetEndpoint},
   document:{id:doc,word:'steadyfile',headers:docs.headers,path:docEndpoint},
   large:{id:large.id,word:'bigragneedle',headers:docs.headers,path:docEndpoint},
   hot:{id:anchor.contentAssetId,word:'steadyhot',headers:hot.headers,path:assetEndpoint},
   empty:{id:undefined,word:'unrepresentedfixtureterm',headers:hot.headers,path:assetEndpoint},
   filtered:{id:anchor.contentAssetId,word:'steadyhot',headers:hot.headers,path:listEndpoint},
  };
  const order=['quiet','document','empty','hot','filtered','hot','hot','hot','filtered','hot','hot','hot',
   'filtered','hot','hot','hot','filtered','hot','hot','hot'] as const;
  const sample=async(index:number,list:Replica[])=>{
   const block=Math.floor(index/order.length),slot=index%order.length;
   const replica=list[(slot+block)%list.length]!;
   const planned=order[slot]!;
   const kind=planned==='document'&&block%4===0?'large':planned;
   const {id,word,headers,path}=samples[kind];
   const suffix=(index.toString(2)).replaceAll('0','!').replaceAll('1','?');
   const query=kind==='hot'?word+' '+suffix:word;
   const reply=kind==='filtered'
    ?await localRequest<SearchReply>(replica.url,path,writeHeaders(hot),{query,mode:'keyword',folderIds:[folder.folderId],limit:1})
    :await localRequest<SearchReply>(replica.url,path,headers,{
     query,topK:1,mode:kind==='hot'?'hybrid':'keyword',...(id?{documentKey:id}:{}),
    });
   const hits=reply.data?.results??[],wrongScope=hits.some(hit=>kind==='empty'||(hit.documentKey??hit.ownerRef?.id)!==id);
   const expected=kind==='empty'?hits.length===0:kind==='large'?hits[0]?.content===large.evidence:hits.length>0;
   return {group:kind,status:reply.status,code:reply.code,wrongScope,expected,
    falseEmpty:reply.status===200&&kind!=='empty'&&!hits.length};
  };
  const backlog=async()=>(await root.query<{outstanding:number;dueAgeMs:number}>(`SELECT count(*)::int AS outstanding,
   coalesce(extract(epoch FROM clock_timestamp()-min(available_at) FILTER(WHERE available_at<=now()
     AND state IN ('queued','retry_scheduled')))*1000,0)::int AS "dueAgeMs"
   FROM tasks WHERE user_id=$1 AND kind LIKE 'kb.content-asset-%' AND state NOT IN ('failed','cancelled','succeeded')`,
  [writer.scope.userId])).rows[0]!;
  const assertAbsence=async(replica:Replica,id:string,word:string)=>{
   let reply:Reply<SearchReply>|undefined;
   await vi.waitFor(async()=>{
    reply=await find(replica,writer,id,word);
    expect(reply.status,reply.code).toBe(200);
   },{interval:100,timeout:12_000});
   expect(reply?.data?.results).toEqual([]);
  };
  const mutate=async(tag:string,offset:number)=>{
   const first=replicas[offset%2]!,second=replicas[(offset+1)%2]!;
   const word='mutationfixture'+tag,revised='replacementfixture'+tag;
   const original=await createWrite(word,first),savedAt=performance.now();
   await visible(original.contentAssetId,word,original.contentAssetRevisionId);
   publishLags.push(performance.now()-savedAt);
   const updated=await localRequest<AssetView>(second.url,'/api/v1/content-assets/'+original.contentAssetId,
    writeHeaders(writer,original.etag),{parts:{raw:revised+' new evidence'}},'PATCH');
   expect(updated.status,updated.code).toBe(200);
   const editAt=performance.now();
   await assertAbsence(first,original.contentAssetId,word);
   await visible(original.contentAssetId,revised,updated.data!.contentAssetRevisionId);
   publishLags.push(performance.now()-editAt);
   const deleted=await localRequest(first.url,'/api/v1/content-assets/'+original.contentAssetId,
    writeHeaders(writer,updated.data!.etag),{},'DELETE');
   expect(deleted.status,deleted.code).toBe(200);
   await assertAbsence(second,original.contentAssetId,revised);
  };
  const window=async(phase:string,rate:number,round:number,list:Replica[],
   {modelDelay=25,seconds=3,write}: {modelDelay?:number;seconds?:number;write?:()=>Promise<void>}={})=>{
   await Promise.all(list.map(replica=>replica.command('reset',modelDelay)));
   const [reads,writes]=await Promise.allSettled([openLoad(rate,seconds,i=>sample(i,list)),write?.()]);
   if(reads.status==='rejected')throw reads.reason;
   const result=reads.value;
   const server=await Promise.all(list.map(replica=>replica.command('snapshot')));
   report('rag-open-loop',{phase,rate,round,seconds,replicas:list.length,modelDelay,...result,server});
   if(writes.status==='rejected')throw writes.reason;
   expect(result.wrongScope).toBe(0);expect(result.wrongResult).toBe(0);
   expect(Object.keys(result.status).every(status=>status==='200'||status==='503')).toBe(true);
   return result;
  };
  try{
   for(let i=0;i<2;i++)replicas.push(await launchReplica(storage,prefix));
   expect(new Set(replicas.map(replica=>replica.pid)).size).toBe(2);
   for(const replica of replicas){
    const warm=await Promise.all([sample(0,[replica]),sample(3,[replica]),sample(4,[replica]),sample(21,[replica])]);
    for(const probe of warm)expect(probe.status,probe.code).toBe(200);
   }
   await replicas[0]!.command('reset');
   const coldLarge=performance.now();
   const largeHit=await localRequest<SearchReply>(replicas[0]!.url,docEndpoint,docs.headers,{query:'bigragneedle',documentKey:large.id,topK:1});
   expect(largeHit.data?.results[0]).toMatchObject({documentKey:large.id,content:large.evidence});
   report('rag-large-origin',{bytes:large.bytes,latencyMs:Math.round(performance.now()-coldLarge),server:await replicas[0]!.command('snapshot')});
   for(let round=1;round<=3;round++){
    const replicaSets=round%2?[replicas.slice(0,1),replicas]:[replicas,replicas.slice(0,1)];
    for(const list of replicaSets){
     const reads=await window('read-only',20,round,list);
     expect(reads.good).toBe(reads.count);
    }
   }
   // Hold consumers while producing an outbox larger than a single dispatch batch.
   const queue=publisher.queues.get('indexing')!;
   await queue.waitUntilReady();
   const seed=[];
   for(let i=0;i<24;i++)seed.push(await createWrite('queuedfixture'+i,replicas[i%2]!));
   const task=(await root.query<{id:string}>(`SELECT task_id AS id FROM kb_content_asset_hybrid_builds WHERE source_id=$1`,
    [seed[0]!.contentAssetId])).rows[0]!;
   const before=(await root.query<{count:number}>("SELECT count(*)::int AS count FROM task_outbox d JOIN tasks t ON t.id=d.task_id WHERE t.user_id=$1 AND d.status='pending'",[writer.scope.userId])).rows[0]!.count;
   expect(before).toBeGreaterThanOrEqual(24);
   const delivery=await vi.waitFor(async()=>{
    await Promise.all(schedulers.map(scheduler=>scheduler.dispatch()));
    const row=(await root.query<{id:string}>("SELECT id FROM task_outbox WHERE task_id=$1 AND status='sent'",[task.id])).rows[0];
    expect(row).toBeDefined();
    return row!;
   },{timeout:8000});
   const queued=await queue.getJob(delivery.id);
   expect(queued?.data.taskId).toBe(task.id);
   await queued!.remove();
   await root.query("UPDATE task_outbox SET sent_at=now()-interval '1 minute' WHERE id=$1",[delivery.id]);
   const lossStart=performance.now();
   await schedulers[1]!.recover();
   workers=createTaskWorkers(work,worker);
   const monitor=async()=>{
    while(!finished){
     const state=await backlog();
     maxDueAgeMs=Math.max(maxDueAgeMs,state.dueAgeMs);
     await Promise.all(schedulers.map(scheduler=>scheduler.dispatch()));
     await wait(100);
    }
   };
   dispatch=monitor().catch(error=>{backgroundError=error;});
   recovered=visible(seed[0]!.contentAssetId,'queuedfixture0',seed[0]!.contentAssetRevisionId)
    .then(()=>{confirmedLossMs=Math.round(performance.now()-lossStart);}).catch(error=>{backgroundError=error;});
   let mutationCycles=0;
   for(let round=1;round<=3;round++){
    for(const rate of [5,20,60,120,240,480,960]){
     await window('read-write',rate,round,replicas,{write:()=>mutate(round+'x'+rate,mutationCycles)});
     mutationCycles++;
    }
   }
   await window('sustained',240,1,replicas,{seconds:25,write:async()=>{
    for(let i=0;i<5;i++){
     await mutate('sustainx'+i,i);
     mutationCycles++;
     if(i<4)await wait(4000);
    }
   }});
   await recovered;
   if(backgroundError)throw backgroundError;
   expect(confirmedLossMs).not.toBeNull();
   const finalBacklog=await vi.waitFor(async()=>{
    const state=await backlog();
    expect(state.outstanding).toBe(0);
    return state;
   },{interval:100,timeout:15_000});
   for(const [i,saved] of seed.entries())await visible(saved.contentAssetId,'queuedfixture'+i,saved.contentAssetRevisionId);
   report('rag-write-recovery',{initialOutbox:before,schedulers:2,lostDeliveryRecoveryMs:confirmedLossMs,mutationCycles,maxDueAgeMs,
    firstSearchableP50:percentile(publishLags,0.5),firstSearchableP95:percentile(publishLags,0.95),finalBacklog,seedSearchable:seed.length});
   const stress=await window('slow-model',200,1,replicas,{modelDelay:1000});
   expect(stress.status['503']??0).toBeGreaterThan(0);
   expect(stress.perGroup.quiet?.good).toBeGreaterThan(0);
   const after=await window('recovered',20,1,replicas);
   expect(after.good).toBe(after.count);
   await root.query("UPDATE workspaces SET state='disabled' WHERE id=$1",[docs.scope.workspaceId]);
   expect((await localRequest<SearchReply>(replicas[0]!.url,docEndpoint,docs.headers,{query:'steadyfile',documentKey:doc})).data?.results).toEqual([]);
   await root.query('UPDATE user_sessions SET revoked_at=now() WHERE id=$1',[quiet.scope.sessionId]);
   expect((await find(replicas[1]!,quiet,quietAsset.contentAssetId,'steadyquiet')).status).toBe(401);
  }finally{
   finished=true;
   await Promise.allSettled([dispatch,recovered]);
   await Promise.allSettled([...replicas.map(replica=>replica.close()),workers?.close(),publisher.close(),schedulerPool.end()]);
  }
 },240_000);

 it('measures account-scoped retrieval at 1k, 10k and 100k indexed document chunks',async()=>{
  const f=await tenant(),foreign=await tenant();
  const anchor=await text(f,'scaleunique original evidence retained at every size');
  const unrelated=await text(foreign,'foreignledger evidence in another account');
  const client=createMilvusClient(settings.milvus);
  let previous=0;
  try{
   await client.connectPromise;
   const collection=snapshotForSource(settings,'text','markdown').target.collection;
   // Free the other fixture collections and seed bounded sealed segments on the small Docker VM.
   for(const name of [settings.kb.contentAssetCollection,settings.kb.documentCollection,collection]){
    const exists=await client.hasCollection({collection_name:name});
    expect(exists.status.error_code).toBe('Success');
    if(exists.value)expect((await client.releaseCollection({collection_name:name})).error_code).toBe('Success');
   }
   const analyzed=await client.runAnalyzer({text:[corpusToken],analyzer_params:MULTI_ANALYZER_PARAMS.analyzers.en!,with_detail:true});
   expect(analyzed.status.error_code).toBe('Success');
   const key='unicode\0'+analyzed.results[0]!.tokens[0]!.token;
   const term=(await new PgLexicalDictionary(work).coordinates([key],true)).get(key)!;
   for(const points of [1000,10000,100000]){
    for(let offset=previous;offset<points;offset+=10000){
     await scaleBatch(f,offset/10,Math.min(offset+10000,points)/10,client,term);
     const sealed=await client.flushSync({collection_names:[collection],timeout:30_000});
     expect(sealed.flushed).toBe(true);
    }
    previous=points;
    const replica=await launchReplica(storage,prefix);
    try{
     const query=async(q:string,documentKey?:string,caller=f)=>localRequest<SearchReply>(replica.url,docEndpoint,caller.headers,{query:q,topK:3,...(documentKey?{documentKey}:{})});
     const coldStarted=performance.now(),cold=await query('scaleunique',anchor);
     const coldMs=Math.round(performance.now()-coldStarted);
     expect(cold.data?.results[0]?.documentKey).toBe(anchor);
     expect((await query('scaleunique',anchor,foreign)).data?.results).toEqual([]);
     expect((await query('foreignledger',unrelated,foreign)).data?.results[0]?.documentKey).toBe(unrelated);
     for(const kind of ['empty','selective','broad'] as const){
      await replica.command('reset');
      const stats=await openLoad(10,2,async()=>{
       const reply=kind==='empty'?await query('foreignledger'):kind==='selective'?await query('scaleunique',anchor):await query(corpusToken);
       const hits=reply.data?.results??[];
       const wrongScope=hits.some(hit=>kind==='selective'?hit.documentKey!==anchor:kind==='broad'?!hit.documentKey?.startsWith('10000000-'):true);
       return {group:kind,status:reply.status,code:reply.code,wrongScope,expected:kind==='empty'?hits.length===0:hits.length>0,
        falseEmpty:reply.status===200&&kind!=='empty'&&!hits.length};
      });
      const server=await replica.command('snapshot');
      report('rag-scale',{backgroundPoints:points,kind,coldMs,...stats,server});
      expect(stats.good).toBe(stats.count);expect(stats.wrongScope).toBe(0);
      if(kind==='empty')expect(server.pgPointChecks).toBe(0);
      expect(server.sdkSearches).toBe(stats.count);
     }
    }finally{await replica.close();}
    expect((await client.releaseCollection({collection_name:collection})).error_code).toBe('Success');
   }
  }finally{await client.closeConnection();}
 },240_000);
});
