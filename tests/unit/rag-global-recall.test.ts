import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type pg from 'pg';
import { expect, it, vi } from 'vitest';
import { digest } from '../../src/lib/crypto.js';
import type { HybridIndex, KeywordIndex, RecallHit, SearchOptions } from '../../src/lib/search-index/types.js';
import { snapshotForSource } from '../../src/modules/kb/profile.js';
import { RagQueryService, type RagQueryDependencies } from '../../src/modules/rag/query-service.js';
import { RecallWindows } from '../../src/modules/rag/recall-window.js';
import { SearchQueryTiming } from '../../src/modules/rag/query-timing.js';
import { fuseRankedRecall, type RerankAdapter } from '../../src/modules/rag/search.js';
import { config } from '../helpers.js';

it.each([8000,1000])('rejects expired sessions before recall with a %i ms deadline',async deadlineMs=>{
 const scope={userId:randomUUID(),sessionId:randomUUID(),traceId:randomUUID()};
 const query=vi.fn<(statement:string)=>Promise<{rows:never[];rowCount:number}>>(async()=>({rows:[],rowCount:0}));
 const connect=vi.fn(async()=>Object.assign(new EventEmitter(),{query,release(){}}));
 const pool={options:{statement_timeout:5000,connectionTimeoutMillis:2000},query,connect} as unknown as pg.Pool;
 const index=vi.fn();
 const service=new RagQueryService(pool,config(),{index,limits:{deadlineMs}});
 try{
  await expect(service.query(scope,{query:'expired session'})).rejects.toMatchObject({code:'AUTH_SESSION_EXPIRED'});
  expect(index).not.toHaveBeenCalled();
  expect(query.mock.calls.filter(([sql])=>sql.includes('FOR SHARE OF s'))).toHaveLength(1);
  if(deadlineMs===8000){
   expect(connect).not.toHaveBeenCalled();
   expect(query).toHaveBeenCalledTimes(1);
  }else{
   expect(connect).toHaveBeenCalledOnce();
   expect(query.mock.calls.some(([sql])=>sql.includes("set_config('statement_timeout'"))).toBe(true);
  }
 }finally{await service.close();}
});

it('fuses global branch ranks without enumerating PostgreSQL points before recall', async () => {
 const settings=config();
 Object.assign(settings.milvus,{denseCandidates:3,bm25Candidates:4,hybridCandidates:4,rrfK:60});
 settings.rag.rerankProvider='disabled';
 const scope={userId:randomUUID(),sessionId:randomUUID(),traceId:randomUUID()};
 const buildId=randomUUID(),sourceId=randomUUID(),revision=randomUUID();
 const snapshot=snapshotForSource(settings,'content_asset','markdown');
 let content='';
 const rows=Array.from({length:300},(_,ordinal)=>{
  const point=ordinal===0?'A':ordinal===1?'B':ordinal===256?'C':`filler-${ordinal}`;
  const body=`chunk ${point}\n`,start=content.length;content+=body;
  return {build_id:buildId,point_id:point,ordinal,source_start:start,source_end:content.length,content_hash:digest(body),chunk_count:300};
 });
 const build={id:buildId,source_type:'content_asset',source_id:sourceId,source_revision:revision,user_id:scope.userId,
  content_hash:digest(content),snapshot,published:true,status:'ready',chunk_count:300,content_asset_revision_id:randomUUID()};
 const sql=vi.fn(async(query:string,values:unknown[]=[])=>{
  if(query.includes('FROM user_sessions'))return {rows:[{id:scope.sessionId}],rowCount:1};
  if(query.includes('AS chunk'))return {rows:rows.filter(row=>(values[3] as string[]).includes(row.point_id)).map(chunk=>({...build,chunk}))};
  if(query.includes('SELECT b.id,b.source_type'))return {rows:[query.includes('AS source_body')?{...build,source_body:content}:build],rowCount:1};
  if(['BEGIN','COMMIT','ROLLBACK'].includes(query)||query.includes("set_config('statement_timeout'"))return {rows:[],rowCount:0};
  throw new Error(`UNEXPECTED_SQL: ${query}`);
 });
 const pool={connect:async()=>Object.assign(new EventEmitter(),{query:sql,release:vi.fn()})} as unknown as pg.Pool;
 const denseScores:Record<string,number>={A:100,B:90,C:10},keywordScores:Record<string,number>={B:100,C:90,A:80};
 const recall=(scores:Record<string,number>,options:SearchOptions):RecallHit[]=>rows.filter(row=>options.scope.accountWide||options.scope.pointIds?.includes(row.point_id))
  .map(row=>({chunkKey:row.point_id,content:content.slice(row.source_start,row.source_end),score:scores[row.point_id]??0}))
  .sort((a,b)=>b.score-a.score||a.chunkKey.localeCompare(b.chunkKey)).slice(0,options.limit);
 const search=vi.fn(async(_vector:readonly number[],options:SearchOptions)=>recall(denseScores,options));
 const searchKeyword=vi.fn(async(_query:string,options:SearchOptions)=>recall(keywordScores,options));
 const hybridSearch=vi.fn(async(_vector:readonly number[],_query:string,options:SearchOptions)=>fuseRankedRecall([
  recall(denseScores,{...options,limit:3}),recall(keywordScores,{...options,limit:4}),
 ],options.limit,60));
 const index:HybridIndex={kind:'hybrid',ensureReady:vi.fn(async()=>{}),upsert:vi.fn(async()=>{}),deletePoints:vi.fn(async()=>{}),close:vi.fn(async()=>{}),search,searchKeyword,hybridSearch};
 // C wins if each window assigns its own rank 1 before the windows are merged.
 const local=([rows.slice(0,256),rows.slice(256)]).flatMap(window=>{
  const options={scope:{userId:scope.userId,pointIds:window.map(row=>row.point_id)},limit:4};
  return fuseRankedRecall([recall(denseScores,{...options,limit:3}),recall(keywordScores,options)],4,60);
 }).sort((a,b)=>b.score-a.score||a.chunkKey.localeCompare(b.chunkKey));
 expect(local[0]!.chunkKey).toBe('C');
 const service=new RagQueryService(pool,settings,{index:()=>index,embedding:{model:snapshot.embedding!.model,dimensions:1024,embed:async()=>[Array<number>(1024).fill(0)]}});
 try{
  const result=await service.query(scope,{query:'needle',mode:'hybrid',topK:1});
  expect(result.results).toHaveLength(1);expect(result.results[0]!.chunkKey).toBe('B');
  expect(result.results[0]!.rrfScore).toBeCloseTo(1/62+1/61);
  const expectedScope={userId:scope.userId,accountWide:true};
  expect(search.mock.calls.map(call=>call[1])).toEqual([{scope:expectedScope,filter:{},limit:3,signal:expect.any(AbortSignal)}]);
  expect(searchKeyword.mock.calls.map(call=>call[1])).toEqual([{scope:expectedScope,filter:{},limit:4,signal:expect.any(AbortSignal)}]);
  expect(sql.mock.calls.some(([statement])=>statement.includes('SELECT c.*'))).toBe(false);
  expect(sql.mock.invocationCallOrder[sql.mock.calls.findIndex(([statement])=>statement.includes('AS chunk'))]).toBeGreaterThan(search.mock.invocationCallOrder[0]!);
  expect(hybridSearch).not.toHaveBeenCalled();
 }finally{await service.close();}
});

it.each(['rerank','topK','missing','revokedDuringRerank'] as const)('hydrates only the ranked bodies needed for %s', async strategy => {
 const settings=config();
 settings.kb.indexLayout='sparse-v1';
 const scope={userId:randomUUID(),sessionId:randomUUID(),traceId:randomUUID()};
 const snapshot=snapshotForSource(settings,'content_asset','markdown');
 const fixtures=['first','second','superseded'].map((pointId,index)=>{
  const content=pointId+' candidate',source='🚀'+content;
  const build={id:randomUUID(),source_type:'content_asset',source_id:randomUUID(),source_revision:randomUUID(),
   user_id:scope.userId,content_hash:digest(source),snapshot,published:true,status:'ready',
   chunk_count:1,content_asset_revision_id:randomUUID()};
  const row={build_id:build.id,point_id:pointId,ordinal:0,source_start:'🚀'.length,source_end:source.length,content_hash:digest(content),chunk_count:1};
  return {build,row,source,hit:{chunkKey:pointId,score:3-index}};
 });
 let revoked=false;
 let deleted=false;
 const sql=vi.fn(async(query:string,values:unknown[]=[])=>{
  if(query.includes('FROM user_sessions'))return revoked?{rows:[],rowCount:0}:{rows:[{id:scope.sessionId}],rowCount:1};
  const visible=deleted?fixtures.filter(f=>f.row.point_id!=='second'):fixtures;
  if(query.includes('AS chunk'))return {rows:visible.map(f=>({...f.build,chunk:f.row}))};
  if(query.includes('SELECT b.id,b.source_type')){
   const ids=values[3] as string[]|null;
   const selected=ids?visible.filter(f=>ids.includes(f.build.id)):visible;
   if(query.includes('AS source_body')){
    // The database may return a different order, and a revision can disappear after recall.
    return {rows:selected.filter(f=>f.row.point_id!=='superseded'&&!(strategy==='missing'&&f.row.point_id==='first'))
     .reverse().map(f=>({...f.build,source_body:f.source}))};
   }
   return {rows:selected.map(f=>f.build)};
  }
  if(['BEGIN','COMMIT','ROLLBACK'].includes(query)||query.includes("set_config('statement_timeout'"))return {rows:[],rowCount:0};
  throw new Error(`UNEXPECTED_SQL: ${query}`);
 });
 const pool={connect:async()=>Object.assign(new EventEmitter(),{query:sql,release:vi.fn()})} as unknown as pg.Pool;
 const recall=(options:SearchOptions)=>fixtures.filter(f=>options.scope.accountWide||options.scope.pointIds?.includes(f.row.point_id)).map(f=>f.hit);
 const index:HybridIndex={kind:'hybrid',ensureReady:async()=>{},upsert:async()=>{},deletePoints:async()=>{},close:async()=>{},
  search:async(_vector,options)=>recall(options),searchKeyword:async(_query,options)=>recall(options),hybridSearch:async()=>[]};
 const rerank=vi.fn<RerankAdapter['rerank']>(async(_query,candidates)=>{
  if(strategy==='revokedDuringRerank')revoked=true;
  if(strategy==='rerank')deleted=true;
  return candidates.map((candidate,i)=>({...candidate,rerankScore:i}));
 });
 const useRerank=strategy==='rerank'||strategy==='revokedDuringRerank';
 const service=new RagQueryService(pool,settings,{index:()=>index,...(useRerank?{rerank:{rerank}}:{}),
  embedding:{model:snapshot.embedding!.model,dimensions:1024,embed:async()=>[Array<number>(1024).fill(0)]}});
 try{
  const pending=service.query(scope,{query:'candidate',mode:'hybrid',topK:1});
  if(strategy==='revokedDuringRerank'){
   await expect(pending).rejects.toMatchObject({statusCode:401,code:'AUTH_SESSION_EXPIRED'});
   expect(rerank).toHaveBeenCalledOnce();
   return;
  }
  const result=await pending;
  const bodyQueries=sql.mock.calls.filter(([query])=>query.includes('AS source_body'));
  expect(sql.mock.calls.filter(([query])=>query.includes('SELECT b.id,b.source_type')
   && !query.includes('AS source_body') && !query.includes('AS chunk'))).toHaveLength(0);
  if(strategy==='rerank'){
   expect(rerank.mock.calls[0]?.[1].map(c=>c.chunkKey)).toEqual(['first','second']);
   expect(bodyQueries.map(call=>call[1]?.[3])).toEqual([fixtures.map(f=>f.build.id)]);
  }else{
   expect(rerank).not.toHaveBeenCalled();
   expect(bodyQueries.map(call=>call[1]?.[3])).toEqual([[fixtures[0]!.build.id]]);
  }
  if(strategy==='missing'){expect(result.results).toEqual([]);return;}
  const expected=strategy==='rerank'?'second':'first';
  expect(result.results).toHaveLength(1);
  expect(result.results[0]).toMatchObject({chunkKey:expected,content:expected+' candidate',sourceStart:'🚀'.length});
  if(strategy==='rerank'){
   const next=await service.query(scope,{query:'candidate',mode:'keyword',topK:1});
   expect(next.results).toEqual([expect.objectContaining({chunkKey:'first'})]);
  }
 }finally{await service.close();}
});

it.each([false, true])('uses the document body when Milvus text is ignored (%s)', async plainIndexText => {
 const scope = {userId: randomUUID(), sessionId: randomUUID(), traceId: randomUUID()};
 const workspaceId = randomUUID();
 const content = 'Text from the selected revision';
 const build = {
  id: randomUUID(), source_type: 'text', source_id: randomUUID(), source_revision: digest(content),
  content_hash: digest(content), workspace_id: workspaceId, chunk_count: 1, plain_index_text: plainIndexText,
 };
 const chunk = {point_id: 'selected', ordinal: 0, source_start: 0, source_end: content.length, content_hash: digest(content)};
 const sql = vi.fn(async (statement: string) => {
  if (statement.includes('FROM user_sessions')) return {rows: [{id: scope.sessionId}], rowCount: 1};
  if (statement.includes('FROM workspaces WHERE')) return {rows: [{id: workspaceId}]};
  if (statement.includes('AS chunk')) return {rows: [{...build, chunk}]};
  if (statement.includes('AS source_body')) return {rows: [{...build, source_body: content}]};
  return {rows: []};
 });
 const pool = {connect: async () => Object.assign(new EventEmitter(), {query: sql, release() {}})} as unknown as pg.Pool;
 const index: KeywordIndex = {
  kind: 'keyword', ensureReady: async () => {}, upsert: async () => {}, deletePoints: async () => {}, close: async () => {},
  searchKeyword: async () => [{chunkKey: chunk.point_id, content: 'Different indexed text', score: 1}],
 };
 const service = new RagQueryService(pool, config(), {index: () => index});
 try {
  const {results} = await service.query(scope, {query: 'selected', sourceType: 'file', topK: 1});
  expect(results.map(hit => hit.content)).toEqual(plainIndexText ? [] : [content]);
  expect(sql.mock.calls.filter(([statement]) => statement.includes('AS source_body'))).toHaveLength(plainIndexText ? 0 : 1);
 } finally {
  await service.close();
 }
});

it('checks the selected document workspace after preview',async()=>{
 const scope={userId:randomUUID(),sessionId:randomUUID(),traceId:randomUUID()};
 const workspaceId=randomUUID(), resourceId=randomUUID();
 const content=`Selected text <KBIMAGE uuid="${resourceId}" />`;
 const build={id:randomUUID(),source_type:'text',source_id:randomUUID(),source_revision:digest(content),
  content_hash:digest(content),workspace_id:workspaceId,chunk_count:1};
 const chunk={point_id:'selected',ordinal:0,source_start:0,source_end:content.length,content_hash:digest(content)};
 let enabled=true;
 const sql=vi.fn(async(statement:string,values:unknown[]=[])=>{
  if(statement.includes('FROM user_sessions'))return {rows:[{id:scope.sessionId}],rowCount:1};
  if(statement.includes('FROM workspaces WHERE')){
   expect(values).toEqual([scope.userId,enabled?null:[workspaceId]]);
   return {rows:enabled?[{id:workspaceId}]:[]};
  }
  if(statement.includes('AS chunk'))return {rows:[{...build,chunk}]};
  if(statement.includes('AS source_body'))return {rows:[{...build,source_body:content}]};
  if(statement.includes('SELECT b.id,b.source_type'))return {rows:[build]};
  return {rows:[]};
 });
 const pool={connect:async()=>Object.assign(new EventEmitter(),{query:sql,release(){}})} as unknown as pg.Pool;
 const searchKeyword=vi.fn(async()=>[{chunkKey:chunk.point_id,content,score:1}]);
 const index:KeywordIndex={kind:'keyword',ensureReady:async()=>{},upsert:async()=>{},deletePoints:async()=>{},close:async()=>{},searchKeyword};
 const resolveImages=vi.fn<NonNullable<RagQueryDependencies['resolveImages']>>(async()=>{
  enabled=false;
  return new Map();
 });
 const service=new RagQueryService(pool,config(),{index:()=>index,resolveImages});
 try{
  expect((await service.query(scope,{query:'selected',sourceType:'file',assetMode:'links',topK:1})).results).toEqual([]);
  expect(resolveImages).toHaveBeenCalledOnce();
  expect(searchKeyword).toHaveBeenCalledOnce();
 }finally{await service.close();}
});

it.each([{workspaceIds:[]},{workspaceIds:[randomUUID()]}])(
 'bounds document recall by authorization and the candidate limit (%j)', async ({workspaceIds}) => {
 const scope={userId:randomUUID(),sessionId:randomUUID(),traceId:randomUUID()};
 const candidateBatches:number[]=[];
 const sql=vi.fn(async (statement:string,values:unknown[]=[])=>{
  if(statement.includes('FROM user_sessions'))return {rows:[{id:scope.sessionId}],rowCount:1};
  if(statement.includes('FROM workspaces WHERE'))return {rows:workspaceIds.map(id=>({id}))};
  if(statement.includes('AS chunk')){
   candidateBatches.push((values[3] as string[]).length);
   return {rows:[]};
  }
  if(['BEGIN','COMMIT','ROLLBACK'].includes(statement)||statement.includes("set_config('statement_timeout'"))return {rows:[]};
  throw new Error('Unexpected document lookup');
 });
 const pool={connect:async()=>Object.assign(new EventEmitter(),{query:sql,release(){}})} as unknown as pg.Pool;
 const searchKeyword=vi.fn(async (_query:string,options:SearchOptions):Promise<RecallHit[]>=>{
  expect(options.scope).toEqual({userId:scope.userId,workspaceIds});
  return Array.from({length:options.limit},(_,i)=>({chunkKey:String(i),score:options.limit-i}));
 });
 const index:KeywordIndex={kind:'keyword',ensureReady:async()=>{},upsert:async()=>{},deletePoints:async()=>{},close:async()=>{},searchKeyword};
 const factory=vi.fn(()=>index);
 const service=new RagQueryService(pool,config(),{index:factory});
 try{
  const timing=new SearchQueryTiming();
  const result=await service.query(scope,{query:'needle',sourceType:'file'},timing);
  expect(result.results).toEqual([]);
  if(!workspaceIds.length)expect(factory).not.toHaveBeenCalled();
  const limits=workspaceIds.length?[20]:[];
  expect(searchKeyword.mock.calls.map(([,options])=>options.limit)).toEqual(limits);
  expect(candidateBatches).toEqual(limits.map((limit,i)=>limit-(limits[i-1]??0)));
  expect(timing.snapshot().recall).toMatchObject(workspaceIds.length
   ?{scope:'workspace',rounds:1,requestedCandidates:20,stop:'window'}
   :{scope:'empty',rounds:0,requestedCandidates:0});
 }finally{await service.close();}
});

it('expands only full branches and bounds the largest cumulative window',async()=>{
 const windows=new RecallWindows([{kind:'dense',size:31},{kind:'keyword',size:31}]);
 const recall=vi.fn(async (kind:'dense'|'keyword',size:number)=>Array.from({length:kind==='dense'?1:size},
  (_,i)=>({chunkKey:kind+'-'+i,score:size-i})));
 expect(await windows.advance(recall)).toBeUndefined();
 expect(await windows.advance(recall)).toBeUndefined();
 expect(recall.mock.calls).toEqual([['dense',31],['keyword',31],['keyword',62]]);
 expect(windows.hits().map(branch=>branch.length)).toEqual([1,62]);
 const both=new RecallWindows([{kind:'dense',size:499},{kind:'keyword',size:499}]);
 const full=async (_kind:'dense'|'keyword',size:number)=>Array.from({length:size},(_,i)=>({chunkKey:String(i),score:size-i}));
 let stop=await both.advance(full);
 while(!stop)stop=await both.advance(full);
 expect(stop).toBe('window');
 expect(both.rounds).toBe(2);
 expect(both.requestedCandidates).toBe(2*(499+998));
});

it('returns an empty hybrid page after one scoped batch when no candidate is visible',async()=>{
 const scope={userId:randomUUID(),sessionId:randomUUID(),traceId:randomUUID()};
 const batches:string[][]=[];
 const query=async (statement:string,values:unknown[]=[])=>{
  if(statement.includes('FROM user_sessions'))return {rows:[{id:scope.sessionId}],rowCount:1};
  if(statement.includes('AS chunk'))batches.push(values[3] as string[]);
  return {rows:[],rowCount:0};
 };
 const pool={connect:async()=>Object.assign(new EventEmitter(),{query,release(){}})} as unknown as pg.Pool;
 const recall=(branch:string,size:number)=>Array.from({length:size},(_,i)=>({chunkKey:branch+'-'+i,score:1000-i}));
 const search=vi.fn(async (_vector:readonly number[],options:SearchOptions)=>recall('dense',options.limit));
 const searchKeyword=vi.fn(async (_term:string,options:SearchOptions)=>recall('keyword',options.limit));
 const index:HybridIndex={kind:'hybrid',ensureReady:async()=>{},upsert:async()=>{},deletePoints:async()=>{},close:async()=>{},
  search,searchKeyword,hybridSearch:async()=>[]};
 const queryService=new RagQueryService(pool,config(),{index:()=>index,embedding:{model:'fixture',dimensions:1024,embed:async()=>[Array<number>(1024).fill(1)]}});
 const timing=new SearchQueryTiming();
 try{
  expect((await queryService.query(scope,{query:'no authorized hit',mode:'hybrid',topK:1},timing)).results).toEqual([]);
  expect(search).toHaveBeenCalledOnce();expect(searchKeyword).toHaveBeenCalledOnce();
  expect(batches).toHaveLength(1);
  const candidates=batches.flat();
  expect(candidates).toHaveLength(40);
  expect(new Set(candidates).size).toBe(candidates.length);
  expect(timing.snapshot()).toMatchObject({recall:{requestedCandidates:40,stop:'window'},limits:['recall_window']});
 }finally{await queryService.close();}
});
