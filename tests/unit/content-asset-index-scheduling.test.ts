import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { expect, it, vi } from 'vitest';
import { digest } from '../../src/lib/crypto.js';
import { transaction } from '../../src/modules/identity/store.js';
import { ContentAssetIndexService } from '../../src/modules/ingestion/service.js';
import { snapshotForSource } from '../../src/modules/kb/profile.js';
import { uuidFor } from '../../src/modules/kb/repository.js';
import type { KbBuild, KbSnapshot } from '../../src/modules/kb/types.js';
import type { TaskState } from '../../src/modules/tasks/model.js';
import { config } from '../helpers.js';

const max=50_000;
// The emoji is one code point and occupies two UTF-16 code units.
const atLimit='文'.repeat(max-1)+'📚';
const aboveLimit=atLimit+'字';

function fixture(content:string, options:{hasHistory?:boolean; cleanupError?:Error; sessionValid?:boolean}={}){
 const assetId=randomUUID(), revision=randomUUID();
 const scope={userId:randomUUID(),sessionId:randomUUID(),traceId:randomUUID()};
 const settings=config();
 settings.rag.plainTextMaxChars=max;
 const addedBuilds:KbBuild[]=[];
 const oldBuilds:KbBuild[]=[];
 const tasks=new Map<string,{state:TaskState;retryable:boolean}>();
 const seed=(snapshot:KbSnapshot, override:Partial<KbBuild>={})=>{
  const rawRevision=override.source_revision??'old-revision';
  const build:KbBuild={
   id:uuidFor(JSON.stringify(['content_asset',assetId,rawRevision,snapshot.configHash])),
   source_type:'content_asset',source_id:assetId,source_revision:rawRevision,user_id:scope.userId,
   task_id:randomUUID(),content_hash:digest(content),config_hash:snapshot.configHash,snapshot,
   status:'ready',published:true,cleanup_status:'pending',planned:true,chunk_count:4,toc_status:'ready',toc:[],
   ...override,
  };
  oldBuilds.push(build);
  tasks.set(build.task_id,build.status==='failed'?{state:'failed',retryable:true}:{state:build.published?'succeeded':'queued',retryable:false});
  return build;
 };
 const query=vi.fn(async (sql:string, values:unknown[]=[])=>{
  let rows:unknown[]=[];
  if(sql.includes('FROM user_sessions'))rows=options.sessionValid===false?[]:[{id:scope.sessionId}];
  else if(sql.includes('FROM content_assets asset')){
   expect(sql).toContain('FOR UPDATE OF asset');
   expect(values).toEqual([assetId,scope.userId]);
   rows=[{content,revision,state:'active',processing_status:'ready',asset_kind:'creative',created_at:new Date(),updated_at:new Date()}];
  }else if(sql.startsWith('SELECT 1 FROM content_assets a')&&sql.includes("a.asset_kind='image'")){
   expect(values).toEqual([scope.userId,assetId]);
   rows=[];
  }else if(sql.startsWith('SELECT 1 FROM kb_content_asset_hybrid_builds')){
   expect(values).toEqual([assetId,scope.userId]);
   if(options.cleanupError)throw options.cleanupError;
   rows=options.hasHistory||oldBuilds.length?[{}]:[];
  }else if(sql.startsWith('SELECT * FROM kb_content_asset_hybrid_builds')){
   expect(values).toEqual([assetId,scope.userId,revision]);
   expect(sql).toContain("WHERE source_id=$1 AND user_id=$2 AND (source_revision=$3 OR (published AND status='ready' AND cleanup_status<>'ready'))");
   expect(sql).toContain('ORDER BY (source_revision=$3) DESC');
   const owned=[...addedBuilds,...oldBuilds].filter(build=>build.source_id===assetId&&build.user_id===scope.userId);
   rows=[
    ...owned.filter(build=>build.source_revision===revision),
    ...owned.filter(build=>build.source_revision!==revision&&build.published&&build.status==='ready'&&build.cleanup_status!=='ready'),
   ];
  }else if(sql.startsWith('INSERT INTO kb_content_asset_hybrid_builds')){
   const [id,source_type,source_id,source_revision,user_id,task_id,content_hash,config_hash,snapshot]=values;
   const existing=[...addedBuilds,...oldBuilds].find(build=>build.id===id);
   if(existing){
    existing.task_id=String(task_id);
    return {rows:[existing],rowCount:1};
   }
   const build={id,source_type,source_id,source_revision,user_id,task_id,content_hash,config_hash,
    snapshot:JSON.parse(String(snapshot)),status:'pending',published:false,cleanup_status:'pending',
    planned:false,chunk_count:0,toc_status:'pending',toc:null} as KbBuild;
   addedBuilds.push(build);
   rows=[build];
  }else if(sql.startsWith('SELECT state,retryable,error_code FROM tasks')){
   const owner=tasks.get(String(values[0]));
   rows=owner?[owner]:[];
  }else if(sql.startsWith('INSERT INTO tasks')){
   tasks.set(String(values[0]),{state:'queued',retryable:false});
  }else if(!(/^(?:INSERT INTO task_|UPDATE tasks|UPDATE kb_content_asset_hybrid_builds)/.test(sql)
     ||sql.includes('INSERT INTO task_outbox(id,task_id,available_at)')
     ||sql.includes('INSERT INTO task_events(task_id,sequence,state)')
     ||['BEGIN','COMMIT','ROLLBACK'].includes(sql))){
   throw new Error('UNEXPECTED_SQL: '+sql);
  }
  return {rows,rowCount:rows.length};
 });
 const tx=Object.assign(new EventEmitter(),{query,release(){}});
 const pool={connect:async()=>tx} as unknown as pg.Pool;
 const service=new ContentAssetIndexService(pool,settings);
 const auto=()=>transaction(pool,client=>service.scheduleOwned(client,scope,assetId));
 const strict=()=>transaction(pool,client=>service.schedule(client,scope,assetId));
 const statements=()=>query.mock.calls.map(([sql])=>sql);
 const taskInserts=()=>statements().filter(sql=>sql.startsWith('INSERT INTO tasks'));
 return {assetId,revision,scope,settings,addedBuilds,auto,strict,statements,taskInserts,query,seed};
}

it('schedules a body at the index limit counting Unicode code points',async()=>{
 const f=fixture(atLimit);
 const build=await f.auto();
 expect(build?.source_revision).toBe(f.revision);
 expect(f.taskInserts()).toHaveLength(1);
 expect(f.taskInserts()[0]).toContain("'kb.content-asset-index'");
 expect(f.statements().at(-1)).toBe('COMMIT');
});

it.each([false,true])('commits an oversized automatic save and queues cleanup only with history (%s)',async hasHistory=>{
 const f=fixture(aboveLimit,{hasHistory});
 await expect(f.auto()).resolves.toBeUndefined();
 expect(f.statements().at(-1)).toBe('COMMIT');
 expect(f.addedBuilds).toHaveLength(0);
 expect(f.taskInserts()).toHaveLength(hasHistory?1:0);
 if(hasHistory){
  expect(f.taskInserts()[0]).toContain("'kb.content-asset-cleanup'");
  const input=f.query.mock.calls.find(([sql])=>sql.startsWith('INSERT INTO task_inputs'))?.[1];
  expect(JSON.parse(String(input?.[2]))).toEqual({contentAssetId:f.assetId});
 }
});

it('keeps the 413 for explicit scheduling without creating a task',async()=>{
 const f=fixture(aboveLimit,{hasHistory:true});
 await expect(f.strict()).rejects.toMatchObject({statusCode:413,code:'RAG_PLAIN_TEXT_TOO_LARGE'});
 expect(f.statements().at(-1)).toBe('ROLLBACK');
 expect(f.taskInserts()).toHaveLength(0);
 expect(f.statements().some(sql=>sql.startsWith('SELECT 1 FROM kb_'))).toBe(false);
});

it('checks explicit ownership before reading the asset',async()=>{
 const f=fixture(aboveLimit,{sessionValid:false});
 await expect(f.strict()).rejects.toMatchObject({code:'AUTH_SESSION_EXPIRED'});
 expect(f.statements().some(sql=>sql.includes('FROM content_assets asset'))).toBe(false);
});

it('propagates a database failure during automatic cleanup scheduling',async()=>{
 const f=fixture(aboveLimit,{cleanupError:new Error('DB_UNAVAILABLE')});
 await expect(f.auto()).rejects.toThrow('DB_UNAVAILABLE');
 expect(f.statements().at(-1)).toBe('ROLLBACK');
});

const tuningCases=[
 ['indexingConcurrency',3],
 ['embeddingBatchSize',4],
 ['embeddingTimeoutMs',14_000],
 ['embeddingMaxRetries',0],
] as const;

it.each(tuningCases)('preserves vector identities when only %s changes',async (setting,value)=>{
 const f=fixture('同一份笔记的正文');
 f.settings.rag.indexingConcurrency=1;
 const prior=snapshotForSource(f.settings,'content_asset','markdown');
 // JSONB may return keys in a different order.
 const {collection,database,connectionId}=prior.target;
 const saved={...prior,target:{collection,database,connectionId},configHash:digest('previous build'),pointIdentityHash:digest('previous points')};
 f.seed(saved);
 f.settings.rag[setting]=value;
 const requested=snapshotForSource(f.settings,'content_asset','markdown');
 expect(requested.configHash).toBe(prior.configHash);
 const scheduled=await f.auto();
 expect(scheduled).toMatchObject({source_revision:f.revision,config_hash:saved.configHash,snapshot:{
  configHash:saved.configHash,pointIdentityHash:saved.pointIdentityHash,indexing:requested.indexing,
 }});
 expect(f.taskInserts()).toHaveLength(1);
 expect(await f.auto()).toEqual(scheduled);
 expect(f.taskInserts()).toHaveLength(1);
});

it('prefers a compatible build of the current revision over an older published build',async()=>{
 const f=fixture('同一份笔记的正文');
 const candidate=snapshotForSource(f.settings,'content_asset','markdown');
 const current=f.seed(candidate,{source_revision:f.revision,status:'pending',published:false});
 f.settings.rag.indexingConcurrency=1;
 f.seed(snapshotForSource(f.settings,'content_asset','markdown'));
 f.settings.rag.indexingConcurrency=3;
 expect(await f.auto()).toEqual(current);
 expect(f.taskInserts()).toHaveLength(0);
});

it('reattaches a failed build of the current revision to a new task with its saved snapshot',async()=>{
 const f=fixture('同一份笔记的正文');
 const prior=snapshotForSource(f.settings,'content_asset','markdown');
 const failed=f.seed(prior,{source_revision:f.revision,status:'failed',published:false});
 const oldTaskId=failed.task_id;
 f.settings.rag.indexingConcurrency=3;
 expect(await f.auto()).toMatchObject({id:failed.id,snapshot:prior});
 expect(failed.task_id).not.toBe(oldTaskId);
 expect(f.addedBuilds).toHaveLength(0);
 expect(f.taskInserts()).toHaveLength(1);
});

it.each(['model','collection','owner','cleaned','point hash'] as const)('uses the requested identity if the prior build has a different %s',async field=>{
 const f=fixture('同一份笔记的正文');
 const previous=config();
 previous.rag.indexingConcurrency=1;
 if(field==='model')previous.rag.embeddingModel='different-model';
 if(field==='collection')previous.kb.contentAssetCollection='other_collection';
 const prior=snapshotForSource(previous,'content_asset','markdown');
 if(field==='point hash')delete prior.pointIdentityHash;
 f.seed(prior,field==='owner'?{user_id:randomUUID()}:field==='cleaned'?{cleanup_status:'ready'}:{});
 const requested=snapshotForSource(f.settings,'content_asset','markdown');
 expect(await f.auto()).toMatchObject({config_hash:requested.configHash,snapshot:requested});
});
