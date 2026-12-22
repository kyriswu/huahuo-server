import { EventEmitter } from 'node:events';
import type pg from 'pg';
import { beforeEach, expect, it, vi } from 'vitest';
import { digest } from '../../src/lib/crypto.js';
import { IndexingError, type EmbeddingAdapter } from '../../src/lib/rag-indexing/index.js';
import type { IndexPoint } from '../../src/lib/search-index/types.js';
import { KnowledgeIndexJobs } from '../../src/modules/kb/jobs.js';
import { snapshotForSource } from '../../src/modules/kb/profile.js';
import { sourceContent, sourceState } from '../../src/modules/kb/repository.js';
import { splitKnowledgeContent, type KbDraft } from '../../src/modules/kb/split.js';
import type { IndexMode, KbBuild, KbSnapshot, KbSource } from '../../src/modules/kb/types.js';
import type { Attempt } from '../../src/modules/tasks/engine.js';
import { config } from '../helpers.js';
import { createApplicationTelemetry, withTelemetryRuntime } from '../../src/observability/telemetry.js';
import { generateDiffEdits } from '../support/kb-diff.js';

vi.mock('pg',async importOriginal=>{
 const actual=await importOriginal<typeof import('pg')>();
 return {...actual,default:{...actual.default,Client:class extends EventEmitter {
  constructor(private readonly options:{sessionQuery:(sql:string,values:unknown[])=>Promise<unknown>}){super();}
  async connect(){}
  async query(sql:string,values:unknown[]=[]){
   if(sql.startsWith('SELECT pg_advisory_lock')||sql==='SELECT 1')return {rows:[]};
   return this.options.sessionQuery(sql,values);
  }
  async end(){}
 }}};
});
vi.mock('../../src/modules/kb/repository.js',async importOriginal=>({
 ...await importOriginal<typeof import('../../src/modules/kb/repository.js')>(),sourceContent:vi.fn(),sourceState:vi.fn(),
}));
vi.mock('../../src/modules/kb/split.js',async importOriginal=>({
 ...await importOriginal<typeof import('../../src/modules/kb/split.js')>(),splitKnowledgeContent:vi.fn(),
}));
beforeEach(()=>vi.clearAllMocks());

it('keeps the text source row locked for status checks without selecting its body',async()=>{
 const {sourceState:readSourceState}=await vi.importActual<typeof import('../../src/modules/kb/repository.js')>('../../src/modules/kb/repository.js');
 const query=vi.fn<(sql:string,values:unknown[])=>Promise<{rows:{revision:string;content:string}[]}>>(
  async()=>({rows:[{revision:'saved-revision',content:'saved text'}]}));
 const tx={query} as unknown as Pick<pg.PoolClient,'query'>;
 const source={source_type:'text' as const,source_id:'source',user_id:'user',workspace_id:'workspace'};

 await expect(readSourceState(tx,source,true,'status')).resolves.toEqual({revision:'saved-revision',deleted:false,format:'markdown'});
 const statusSql=query.mock.lastCall?.[0];
 expect(statusSql).toContain('FOR UPDATE OF j');
 expect(statusSql).not.toContain('raw_content');
 await expect(readSourceState(tx,source)).resolves.toMatchObject({content:'saved text'});
 expect(query).toHaveBeenLastCalledWith(expect.stringContaining('j.raw_content AS content'),['source','user','workspace']);
});

const tokenizer={id:'fixture',model:'fixture',maxInputTokens:1000,count:async(text:string)=>text.length};
const vectorFor=(text:string)=>[1,Number.parseInt(digest(text).slice(0,12),16)];
async function realPlan(content:string,mode:IndexMode){
 const actual=await vi.importActual<typeof import('../../src/modules/kb/split.js')>('../../src/modules/kb/split.js');
 return actual.splitKnowledgeContent(content,mode,{tokenizer});
}
async function realDrafts(content:string,mode:IndexMode){return (await realPlan(content,mode)).chunks;}

function fixture(mode:IndexMode,options:{
 count?:number;failBatch?:number;leaseLost?:boolean;planned?:boolean;changedHash?:boolean;
 body?:string;drafts?:KbDraft[];emptyReason?:'no_model_input';legacyCount?:number;invalidOrdinal?:boolean;reuse?:boolean;maxRetries?:number;
 snapshot?:KbSnapshot;previous?:{build:KbBuild;pointIds:string[]};revision?:string;
}={}){
 const sourceType=mode==='hybrid'?'content_asset':'text';
 const settings=config(),body='Repeated paragraph.\n';
 if(options.maxRetries!==undefined)settings.rag.embeddingMaxRetries=options.maxRetries;
 const snapshot=options.snapshot??snapshotForSource(settings,sourceType,'markdown');
 const drafts:KbDraft[]=options.drafts??Array.from({length:options.count??513},(_,ordinal)=>({ordinal,start:ordinal*body.length,end:(ordinal+1)*body.length,
  coreStart:ordinal*body.length,coreEnd:(ordinal+1)*body.length,sectionId:null,headingPath:[],content:body,embeddingText:body,sparseText:body,
  contentHash:digest(body),inputHash:mode==='hybrid'?digest(JSON.stringify([body,body])):digest(body),charCount:body.length,tokenCount:body.length}));
 const source:KbSource={type:sourceType,id:'source',revision:options.revision??'revision',userId:'user',...(sourceType==='text'?{workspaceId:'workspace'}:{}),content:options.body??body.repeat(drafts.length),format:'markdown'};
 const build:KbBuild={id:options.revision? 'build-'+options.revision:'build',source_type:source.type,source_id:source.id,source_revision:source.revision,user_id:source.userId,...(source.workspaceId?{workspace_id:source.workspaceId??null}:{}),
  task_id:'task',content_hash:digest(source.content),config_hash:snapshot.configHash,snapshot,status:'pending',published:false,cleanup_status:'pending',chunk_count:options.legacyCount??drafts.length,
  planned:options.planned??false,toc_status:'pending',toc:null};
 // Expected IDs use the existing persisted identity, including occurrence across
 // batch boundaries; repeated content must not collapse distinct occurrences.
 const occurrences=new Map<string,number>();
 const pointIds=drafts.map(draft=>{
  const key=draft.contentHash+draft.inputHash,occurrence=occurrences.get(key)??0;
  occurrences.set(key,occurrence+1);
  return digest(JSON.stringify([source.type,source.id,build.snapshot.pointIdentityHash??build.config_hash,key,occurrence]));
 });
 const previous=options.previous;
 const reusable=new Set(previous
  ? previous.build.config_hash===build.config_hash&&previous.build.published?previous.pointIds:[]
  : options.reuse===false?[]:pointIds.filter((_,ordinal)=>ordinal===0||ordinal===256));
 const stored=options.planned?drafts.map((draft,i)=>{
  const last=i===drafts.length-1;
  return {ordinal:last&&options.invalidOrdinal?drafts.length:draft.ordinal,point_id:pointIds[i]!,
   source_start:draft.start,source_end:draft.end,content_hash:last&&options.changedHash?'changed':draft.contentHash,
   input_hash:mode==='hybrid'?draft.inputHash:undefined,index_status:last?'pending':'ready'};
 }):[];
 const inserts:unknown[][]=[],reuses:unknown[][]=[];
 const sql=vi.fn(async(query:string,values:unknown[]=[])=>{
  if(query.includes('FROM kb_')&&query.includes('AND task_id=$4'))return {rows:[build],rowCount:1};
  if(query.startsWith('WITH locked AS MATERIALIZED'))return {
   rows:options.leaseLost?[]:[{id:build.task_id,user_id:source.userId,workspace_id:source.workspaceId??null}],
   rowCount:options.leaseLost?0:1,
  };
  if(query.startsWith('SELECT task_id FROM'))return {rows:[{task_id:build.task_id}],rowCount:1};
  if(query.startsWith('SELECT requested.point_id')){
   reuses.push(values);
   expect(query).toContain("c.index_status='ready'");expect(query).toContain("b.cleanup_status<>'ready'");
   expect(query).toContain('b.source_id=$2 AND b.user_id=$3 AND b.config_hash=$4');
   expect(query).toContain('c.content_hash=requested.content_hash');
   if(sourceType==='content_asset')expect(query).toContain("AND b.published AND b.status='ready' AND c.input_hash=requested.input_hash");
   return {rows:(values[0] as string[]).filter(id=>reusable.has(id)).map(point_id=>({point_id})),rowCount:0};
  }
  if(query.startsWith('INSERT INTO kb_')){
   expect(query).toContain('ON CONFLICT(build_id,ordinal) DO NOTHING');inserts.push(values);
   if(inserts.length===options.failBatch)throw new Error('BATCH_WRITE_FAILED');
   const width=mode==='hybrid'?13:8;
   for(let offset=0;offset<values.length;offset+=width){
    const row=values.slice(offset,offset+width);
    stored.push({ordinal:Number(row[1]),point_id:String(row[2]),source_start:Number(row[3]),source_end:Number(row[4]),
     content_hash:String(row[5]),input_hash:mode==='hybrid'?String(row[11]):undefined,index_status:String(row[7])});
   }
   return {rows:[],rowCount:values.length/width};
  }
  if(query.startsWith('SELECT ordinal,point_id,source_start,source_end,content_hash,index_status')){
   const rows=query.includes("index_status<>'ready'")?stored.filter(row=>row.index_status!=='ready'):stored;
   return {rows,rowCount:rows.length};
  }
  if(query.includes('SET planned=true,chunk_count=$2')){
   build.planned=true;
   build.chunk_count=Number(values[1]);
  }
  if(query.includes('SELECT b.planned,b.chunk_count'))return {rows:[{planned:build.planned,chunk_count:build.chunk_count,
   total:stored.length,ready:stored.filter(row=>row.index_status==='ready').length,first:stored[0]?.ordinal??null,last:stored.at(-1)?.ordinal??null}],rowCount:1};
  if(query.startsWith('UPDATE kb_')&&query.includes("SET index_status='ready'")){
   const ids=new Set(values[1] as string[]),updated=stored.filter(row=>ids.has(row.point_id));
   for(const row of updated)row.index_status='ready';
   return {rows:[],rowCount:updated.length};
  }
  if(previous&&query.startsWith('SELECT * FROM kb_')&&query.includes('ORDER BY id LIMIT 32')){
   return {rows:[{...previous.build,published:false,status:'superseded'}],rowCount:1};
  }
  if(previous&&query.startsWith('SELECT c.point_id')){
   expect(query).toContain("lb.snapshot #>> '{target,connectionId}'=$3");
   expect(query).toContain("lb.snapshot #>> '{target,database}'=$4");
   expect(query).toContain("lb.snapshot #>> '{target,collection}'=$5");
   expect(query).toContain("lb.status IN ('pending','indexing','ready')");
   if(sourceType==='content_asset')expect(query).toContain("lb.status='failed' AND lb.planned AND lb.cleanup_status<>'ready' AND live.index_status='ready'");
   const target=previous.build.snapshot.target;
   expect(values).toEqual([previous.build.id,expect.any(Number),target.connectionId,target.database,target.collection]);
   const sameTarget=JSON.stringify(target)===JSON.stringify(snapshot.target);
   const protectedIds=new Set(sameTarget?stored.map(row=>row.point_id):[]);
   const rows=previous.pointIds.map((point_id,ordinal)=>({point_id,ordinal,removable:!protectedIds.has(point_id)}))
    .filter(row=>row.ordinal>Number(values[1])).slice(0,128);
   return {rows,rowCount:rows.length};
  }
  if(query.startsWith('SELECT 1 FROM kb_')||query.startsWith('SELECT * FROM kb_')||query.startsWith('UPDATE kb_')||['BEGIN','COMMIT','ROLLBACK'].includes(query))return {rows:[],rowCount:0};
  throw new Error(`UNEXPECTED_SQL: ${query}`);
 });
 const pool={options:{sessionQuery:sql},query:sql,connect:async()=>Object.assign(new EventEmitter(),{query:sql,release:vi.fn()})} as unknown as pg.Pool;
 const upsert=vi.fn<(points:readonly IndexPoint[])=>Promise<void>>(async()=>{}),close=vi.fn(async()=>{});
 const deletePoints=vi.fn<(ids:readonly string[])=>Promise<void>>(async()=>{});
 const common={ensureReady:async()=>{},upsert,deletePoints,close,searchKeyword:async()=>[]};
 const index=mode==='hybrid'?{...common,kind:'hybrid' as const,search:async()=>[],hybridSearch:async()=>[]}:{...common,kind:'keyword' as const};
 vi.mocked(sourceContent).mockResolvedValue(source);vi.mocked(sourceState).mockResolvedValue({revision:source.revision,content:source.content,deleted:!source.content.trim(),format:'markdown'});
 vi.mocked(splitKnowledgeContent).mockResolvedValue({chunks:drafts,emptyReason:options.emptyReason});
 const embed=vi.fn(async(texts:string[])=>texts.map(vectorFor));
 const embedding=vi.fn<(snapshot:KbSnapshot)=>EmbeddingAdapter>(()=>({model:'fixture',dimensions:2,embed}));
 const jobs=new KnowledgeIndexJobs(pool,settings,{index:()=>index,tokenizer:async()=>tokenizer,embedding});
 const attempt={task:{id:build.task_id,user_id:source.userId,workspace_id:source.workspaceId??null},owner:'owner',version:1,attempt:1} as Attempt;
 return {run:()=>jobs.executeBuild(build.id,attempt,sourceType),cleanup:()=>jobs.cleanup(sourceType,source.id,attempt),sql,inserts,reuses,stored,pointIds,reusable,upsert,embed,embedding,close,deletePoints,build};
}

it('batches repeated content asset chunks across boundaries while reusing only returned owned points',async()=>{
 const runtime=createApplicationTelemetry(config('worker'));
 const info=vi.fn<(fields:Record<string,unknown>)=>void>();
 runtime.setLogger({info});
 const f=fixture('hybrid');
 try{
  await withTelemetryRuntime(runtime,()=>f.run());
  expect(info).toHaveBeenCalledExactlyOnceWith(
   expect.objectContaining({event:'rag.index.planned',chunkCount:513,reusedChunkCount:2}),
   'Asset index planned',
  );
  expect(JSON.stringify(info.mock.calls)).not.toContain('Repeated paragraph.');
 }finally{await runtime.shutdown();}
 expect(f.reuses.map(values=>(values[0] as string[]).length)).toEqual([256,256,1]);
 expect(f.reuses.every(values=>values.slice(1,4).join('|')===`source|user|${f.build.config_hash}`)).toBe(true);
 expect(f.inserts.map(values=>values.length/13)).toEqual([256,256,1]);
 expect(f.stored.map(row=>row.point_id)).toEqual(f.pointIds);expect(new Set(f.pointIds).size).toBe(513);
 const written=f.upsert.mock.calls.flatMap(([points])=>points.map(point=>point.id));
 expect(new Set(written)).toEqual(new Set(f.pointIds.filter(id=>!f.reusable.has(id))));
 expect(f.sql.mock.calls.some(([query])=>query.includes("SET published=true,status='ready'"))).toBe(true);
});

it('batches keyword metadata without reuse lookups or embedding calls',async()=>{
 const f=fixture('keyword');await f.run();
 expect(f.reuses).toEqual([]);expect(f.inserts.map(values=>values.length/8)).toEqual([256,256,1]);
 expect(f.stored.map(row=>row.point_id)).toEqual(f.pointIds);
 expect(f.upsert.mock.calls.flatMap(([points])=>points)).toHaveLength(513);expect(f.embed).not.toHaveBeenCalled();
});

it('does not publish a partially inserted plan when a later batch fails',async()=>{
 const f=fixture('hybrid',{failBatch:2});await expect(f.run()).rejects.toThrow('BATCH_WRITE_FAILED');
 expect(f.sql.mock.calls.some(([query])=>query==='ROLLBACK')).toBe(true);
 expect(f.sql.mock.calls.some(([query])=>query.includes('SET planned=true')||query.includes('SET published=true'))).toBe(false);
 expect(f.upsert).not.toHaveBeenCalled();expect(f.close).toHaveBeenCalledTimes(1);
});

it('checks the lease before any batch metadata writes',async()=>{
 const f=fixture('hybrid',{leaseLost:true});await expect(f.run()).rejects.toMatchObject({code:'KB_LEASE_LOST'});
 expect(f.reuses).toEqual([]);expect(f.inserts).toEqual([]);expect(f.upsert).not.toHaveBeenCalled();
});

it('resumes the persisted pending ordinal and still rejects a changed plan before vector writes',async()=>{
 const f=fixture('hybrid',{planned:true});await f.run();
 expect(f.inserts).toEqual([]);expect(f.upsert.mock.calls.flatMap(([points])=>points.map(point=>point.id))).toEqual([f.pointIds[512]]);
 const changed=fixture('hybrid',{planned:true,changedHash:true});await expect(changed.run()).rejects.toMatchObject({code:'KB_PLAN_CHANGED'});
 expect(changed.upsert).not.toHaveBeenCalled();
});

it('publishes merged searchable paragraphs with exact source offsets and removes a bare URL from index inputs',async()=>{
 const body='正文\n\nhttps://example.org/a\n\n尾段';
 const drafts=await realDrafts(body,'hybrid');
 const f=fixture('hybrid',{body,drafts,reuse:false});
 await f.run();
 const inputs=f.embed.mock.calls.flatMap(([inputs])=>inputs);
 expect(inputs).toHaveLength(1);
 expect(inputs[0]).toContain('正文');
 expect(inputs[0]).toContain('尾段');
 expect(inputs[0]).not.toContain('https://');
 expect(f.stored.map(row=>body.slice(row.source_start,row.source_end))).toEqual([body]);
 expect(f.stored.map(row=>row.ordinal)).toEqual([0]);
 expect(f.sql.mock.calls.find(([query])=>query.includes("SET published=true,status='ready'"))?.[1]).toEqual([f.build.id,null]);
});

it.each(['https://example.org/a','https://example.org/'+'x'.repeat(610)])('publishes a body containing only a URL without embedding or upsert (%s)',async body=>{
 const drafts=await realDrafts(body,'hybrid');
 const {emptyReason}=await realPlan(body,'hybrid');
 const f=fixture('hybrid',{body,drafts,reuse:false,emptyReason});
 await f.run();
 expect(f.inserts).toHaveLength(0);
 expect(f.embed).not.toHaveBeenCalled();
 expect(f.upsert).not.toHaveBeenCalled();
 expect(f.sql.mock.calls.find(([query])=>query.includes("SET published=true,status='ready'"))?.[1]).toEqual([f.build.id,'no_model_input']);
 expect((await realDrafts(body,'keyword')).map(draft=>draft.content).join('')).toBe(body);
});

it.each([{legacyCount:3},{invalidOrdinal:true}])('fails a stale persisted plan before writing index points (%j)',async oldPlan=>{
 const body='正文\n\nhttps://example.org/a\n\n尾段';
 const drafts=await realDrafts(body,'hybrid');
 const f=fixture('hybrid',{body,drafts,planned:true,...oldPlan});
 await expect(f.run()).rejects.toMatchObject({code:'KB_PLAN_CHANGED',retryable:false});
 expect(f.embed).not.toHaveBeenCalled();
 expect(f.upsert).not.toHaveBeenCalled();
});

it.each([false,true])('only marks a partial hybrid build retryable if every failed item can retry (%s)',async retryable=>{
 const body='# 第一节\n正文\n\n# 第二节\n尾段';
 const drafts=await realDrafts(body,'hybrid');
 if(!retryable)drafts[1]!.embeddingText=' ';
 const f=fixture('hybrid',{body,drafts,reuse:false,maxRetries:0});
 if(retryable)f.embed.mockRejectedValueOnce(new IndexingError('INDEX_EMBEDDING_FAILED',true));
 await expect(f.run()).rejects.toMatchObject({code:'KB_INDEX_PARTIAL_FAILURE',retryable});
 expect(f.stored.map(row=>row.index_status)).toEqual(retryable?['pending','pending']:['ready','pending']);
 expect(f.sql.mock.calls.some(([query])=>query.includes("SET published=true,status='ready'"))).toBe(false);
});

it.each([false,true])('reuses four sections under new indexing settings and retires only obsolete points (%s)',async changeSection=>{
 const original='# A\n第一节\n\n# B\n第二节\n\n# C\n第三节\n\n# D\n第四节';
 const settings=config();
 settings.rag.indexingConcurrency=1;
 const prior=snapshotForSource(settings,'content_asset','markdown');
 const first=fixture('hybrid',{body:original,drafts:await realDrafts(original,'hybrid'),snapshot:prior,reuse:false});
 await first.run();
 expect(first.embed.mock.calls.flatMap(([inputs])=>inputs)).toHaveLength(4);

 settings.rag.indexingConcurrency=3;
 const snapshot=snapshotForSource(settings,'content_asset','markdown');
 const body=changeSection?original.replace('第三节','第三节更新'):original;
 const f=fixture('hybrid',{body,drafts:await realDrafts(body,'hybrid'),snapshot,previous:{
  build:{...first.build,id:'old-build',source_revision:'old-revision',status:'ready',published:true},
  pointIds:first.stored.map(row=>row.point_id),
 }});
 await f.run();
 expect(f.embed.mock.calls.flatMap(([inputs])=>inputs)).toHaveLength(changeSection?1:0);
 expect(f.stored.map(row=>row.point_id).filter(id=>first.pointIds.includes(id))).toHaveLength(changeSection?3:4);
 if(changeSection)expect(f.deletePoints).toHaveBeenCalledExactlyOnceWith([first.pointIds[2]],{signal:expect.any(AbortSignal)});
 else expect(f.deletePoints).not.toHaveBeenCalled();
 if(changeSection)expect(f.embedding).toHaveBeenCalledWith(expect.objectContaining({indexing:snapshot.indexing}));
});

async function applyDiffEdit(body:string,revision:string,points:Map<string,IndexPoint>,previous?:{build:KbBuild;pointIds:string[]}){
 const {chunks:drafts,emptyReason}=await realPlan(body,'hybrid');
 const edit=fixture('hybrid',{body,drafts,emptyReason,reuse:false,revision,previous});
 const misses=edit.pointIds.filter(id=>!points.has(id)).length;
 if(body.trim())await edit.run();
 else await edit.cleanup();
 const embedded=edit.embed.mock.calls.flatMap(([texts])=>texts).length;
 expect(embedded).toBe(misses);
 for(const [batch] of edit.upsert.mock.calls)for(const point of batch)points.set(point.id,point);
 for(const [ids] of edit.deletePoints.mock.calls)for(const id of ids)points.delete(id);
 expect(edit.stored).toHaveLength(drafts.length);
 expect(points.size).toBe(drafts.length);
 for(const [ordinal,draft] of drafts.entries()){
  const row=edit.stored[ordinal]!;
  expect(row).toMatchObject({ordinal,source_start:draft.start,source_end:draft.end,content_hash:draft.contentHash,index_status:'ready'});
  expect(points.get(row.point_id)).toMatchObject({content:body.slice(draft.start,draft.end),embedding:vectorFor(draft.embeddingText)});
 }
 return {build:{...edit.build,published:true,status:'ready'},pointIds:[...points.keys()],embedded};
}

it.each(Array.from({length:25},(_,index)=>1200+index))('matches a fresh split through 80 random RAG edits for seed %i',async seed=>{
 const points=new Map<string,IndexPoint>();
 const edits=generateDiffEdits(seed,80);
 expect(generateDiffEdits(seed,80)).toEqual(edits);
 let previous:Awaited<ReturnType<typeof applyDiffEdit>>|undefined;
 for(const {step,operation,content} of edits){
  try{
   const current=await applyDiffEdit(content,String(step),points,previous);
   previous=content.trim()?current:undefined;
  }catch(error){throw new Error(`seed=${seed} step=${step} operation=${operation}`,{cause:error});}
 }
},30_000);

it.each([255,256,257,513])('embeds one changed section when reordering %i explicit sections across write batches',async count=>{
 const paragraphs=Array.from({length:count},(_,i)=>'# Sample '+i%20+'\n'+(i===0?'a'.repeat(499):i===1?'b'.repeat(500):i===2?'c'.repeat(501):'duplicate '+i%20));
 const points=new Map<string,IndexPoint>();
 // Keep the final separator stable when moving repeated paragraphs.
 const first=await applyDiffEdit(paragraphs.join('\n\n')+'\n\n','one',points);
 paragraphs[128]='# Sample 8\nchanged paragraph';
 const next=await applyDiffEdit(paragraphs.reverse().join('\n\n')+'\n\n','two',points,first);
 expect(next.embedded).toBe(1);
});

it('consolidates unheaded paragraphs and recomputes only the changed combined chunks on reorder',async()=>{
 const paragraphs=Array.from({length:255},(_,i)=>'sample paragraph '+i);
 const points=new Map<string,IndexPoint>();
 const first=await applyDiffEdit(paragraphs.join('\n\n')+'\n\n','one',points);
 expect(first.pointIds.length).toBeLessThan(paragraphs.length/10);
 const next=await applyDiffEdit(paragraphs.reverse().join('\n\n')+'\n\n','two',points,first);
 expect(next.embedded).toBeLessThan(paragraphs.length/10);
});
