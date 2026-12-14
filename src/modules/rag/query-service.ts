import type pg from 'pg';
import type {AppConfig} from '../../config/config.js';
import {DomainError,assertScope,transaction,type Scope} from '../identity/store.js';
import {snapshotForSource,kbEmbedding,kbTokenizer,knowledgeIndex,type IndexFactory} from '../kb/profile.js';
import {documentSourceTypes,hasPublishedDocuments,listDocumentWorkspaceIds,listPublishedBuilds,readSourceBody,type KbBuildFilters,type KbPublishedBuild,type KbPublishedChunk} from '../kb/read.js';
import type {KbSourceType,KbSnapshot} from '../kb/types.js';
import type {HybridIndex,KeywordIndex,RecallFilter,RecallHit,RecallScope,SearchOptions} from '../../lib/search-index/types.js';
import {requireIndexKind} from '../../lib/search-index/factory.js';
import {digest} from '../../lib/crypto.js';
import type {EmbeddingClient} from '../../integrations/embedding.js';
import {HttpRerankAdapter,MockRerankAdapter,rerankWithinBudget,fuseRankedRecall,type RerankAdapter,type RagSearchCandidate} from './search.js';
import {SearchQueryTiming} from './query-timing.js';
import { assetKinds } from '../../contracts/asset-kind.js';
import {kbImages,renderKbImages,type KbImage} from '../../lib/kb-images.js';
import {waitForAbort,WorkGate,WorkQueueFullError} from '../../lib/work-gate.js';
import {defaultRagQueryLimits,finalAuthorizationReserveMs,maxImageScanChars,maxQueryImages,OriginBudgetError,RagDeadlineError,RagRequestBudget,type RagQueryLimits} from './query-budget.js';
export type RagQueryMode='keyword'|'dense'|'hybrid';
export interface RagQueryInput extends KbBuildFilters {query:string;mode?:RagQueryMode;sourceType?:'content_asset'|'file';topK?:number;assetMode?:'ids'|'links';}
export interface RagImageRequest{sourceType:KbSourceType;sourceId:string;workspaceId?:string;sourceRevision:string;resourceId:string;}
export interface RagImageLink{url:string;expiresAt:string;}
export const ragImageKey=(image:RagImageRequest)=>JSON.stringify([image.sourceType,image.sourceId,image.workspaceId,image.sourceRevision,image.resourceId]);
export interface RagImageBudget {signal:AbortSignal;remainingMs():number;remainingOriginBytes():number;spendOrigin(bytes:number):void;}
export interface RagQueryDependencies{embedding?:EmbeddingClient;index?:IndexFactory;rerank?:RerankAdapter;limits?:Partial<RagQueryLimits>;resolveImages?:(scope:Scope,images:RagImageRequest[],budget?:RagImageBudget)=>Promise<ReadonlyMap<string,RagImageLink>>;}
interface QueryResult {mode:RagQueryMode;query:string;results:Array<Record<string,unknown>>;}
interface QueryExecution {budget:RagRequestBudget;query(input:RagQueryInput):Promise<QueryResult>;}
interface SharedEmbedding {controller:AbortController;work:Promise<number[]>;waiters:number;}
const maxRecallCandidates = 1000;
const unavailable=(error?:unknown)=>new DomainError(503,'RAG_SEARCH_UNAVAILABLE',false,{cause:error});
export class RagQueryService {
 private indexes=new Map<string,{target:string;index:HybridIndex|KeywordIndex;active:number;revision:number;retired:boolean}>();
 private readonly limits:RagQueryLimits;
 private readonly admissions:WorkGate;
 private readonly indexWork:WorkGate;
 private readonly originWork:WorkGate;
 private readonly embeddingWork:WorkGate;
 private readonly rerankWork:WorkGate;
 private readonly previewWork:WorkGate;
 private readonly embeddings=new Map<string,SharedEmbedding>();
 private readonly draining=new Set<Promise<void>>();
 private readonly shutdown=new AbortController();
 constructor(private readonly pool:pg.Pool,private readonly config:AppConfig,private readonly dependencies:RagQueryDependencies={}){
  this.limits={...defaultRagQueryLimits,...dependencies.limits};
  const {active,queued,perUserActive,perUserQueued,indexConcurrency,originConcurrency,embeddingConcurrency,rerankConcurrency,previewConcurrency}=this.limits;
  this.admissions=new WorkGate(active,queued,perUserActive,perUserQueued);
  this.indexWork=new WorkGate(indexConcurrency,active*2);
  this.originWork=new WorkGate(originConcurrency,active);
  this.embeddingWork=new WorkGate(embeddingConcurrency,active);
  this.rerankWork=new WorkGate(rerankConcurrency,0);
  this.previewWork=new WorkGate(Math.min(previewConcurrency,Math.max(1,originConcurrency-1)),0);
 }
 private reranker():RerankAdapter|undefined{
  const config=this.config;
  return this.dependencies.rerank??(config.rag.rerankProvider==='mock'?new MockRerankAdapter():config.rag.rerankProvider==='http'?new HttpRerankAdapter({baseUrl:config.rag.rerankBaseUrl!,apiKey:config.rag.rerankApiKey,model:config.rag.rerankModel,timeoutMs:config.rag.rerankTimeoutMs}):undefined);
 }
 private acquireIndex(snapshot:KbSnapshot){
  const target=JSON.stringify(snapshot.target),tuning=this.config.milvus;
  const key=JSON.stringify([target,tuning.searchConcurrency,tuning.denseCandidates,tuning.bm25Candidates,tuning.hybridCandidates,tuning.rrfK]);
  let entry=this.indexes.get(key);
  if(!entry){entry={target,index:this.dependencies.index?.(snapshot)??knowledgeIndex(this.config,snapshot,undefined,this.pool),active:0,revision:this.config.runtimeRevision,retired:false};this.indexes.set(key,entry);}
  entry.revision=Math.max(entry.revision,this.config.runtimeRevision);entry.active++;
  const latest=Math.max(...[...this.indexes.values()].filter(e=>e.target===target).map(e=>e.revision));
  for(const other of this.indexes.values())if(other.target===target)other.retired=other.revision<latest||(other.revision===latest&&other!==entry);
  const acquired=entry;
  return {index:entry.index,release:async()=>{
   acquired.active--;
   const closing:Promise<void>[]=[];
   for(const [cacheKey,old]of this.indexes)if(old.retired&&!old.active){this.indexes.delete(cacheKey);closing.push(old.index.close());}
   await Promise.all(closing);
  }};
 }
 async close(){
  this.shutdown.abort(unavailable());
  await Promise.allSettled(this.draining);
  await Promise.all([...this.indexes.values()].map(entry=>entry.index.close()));
  this.indexes.clear();
 }
 query(scope:Scope,input:RagQueryInput,timing=new SearchQueryTiming(),signal?:AbortSignal):Promise<QueryResult>{
  return this.withRequest(scope,timing,signal,request=>request.query(input));
 }
 async withRequest<T>(scope:Scope,timing:SearchQueryTiming,signal:AbortSignal|undefined,run:(request:QueryExecution)=>Promise<T>):Promise<T>{
  const budget=new RagRequestBudget(timing.startedAt,this.limits,signal,this.shutdown.signal);
  let release:(()=>void)|undefined;
  const work=(async()=>{
   budget.check();
   release=await timing.measure('admission',()=>this.admissions.acquire(scope.userId,budget.signal));
   budget.check();
   const value=await run({budget,query:input=>this.search(scope,input,timing,budget)});
   budget.check();
   return value;
  })().catch((error:unknown)=>{budget.cancel(error);throw error;});
  const settled=work.then(()=>{},()=>{}).then(async()=>{await budget.settled();release?.();});
  this.draining.add(settled);
  void settled.finally(()=>this.draining.delete(settled));
  try{return await waitForAbort(work,budget.signal);}
  catch(error){
   if(error instanceof WorkQueueFullError)timing.limited('overload');
   else if(error instanceof RagDeadlineError)timing.limited('deadline');
   else if(signal?.aborted)timing.limited('disconnect');
   if(error instanceof DomainError)throw error;
   throw unavailable(error);
  }finally{
   if(budget.originLimited)timing.limited('origin_bytes');
   if(budget.imageLimited)timing.limited('images');
   timing.originBytes=budget.originBytes;
   budget.dispose();
  }
 }
 private async embedQuery(scope:Scope,query:string,snapshot:KbSnapshot,timing:SearchQueryTiming,budget:RagRequestBudget){
  const tokenizer=await kbTokenizer(snapshot);if(await tokenizer.count(query)>tokenizer.maxInputTokens)throw new DomainError(400,'RAG_QUERY_TOO_LONG');
  budget.check();
  const key=JSON.stringify([scope.userId,query,this.config.runtimeRevision,snapshot.providerMode,snapshot.embedding,
   snapshot.tokenizer,snapshot.indexing.timeoutMs]);
  let shared=this.embeddings.get(key);
  if(!shared){
   const controller=new AbortController();
   const work=this.embeddingWork.run(async()=>{
    const embedder=this.dependencies.embedding??kbEmbedding(this.config,snapshot);
    const vector=(await embedder.embed([query],{signal:controller.signal,textType:'query',onAttempt:a=>timing.embeddingAttempts.push(a)}))[0];
    if(!vector||vector.length!==1024)throw new DomainError(503,'KB_EMBEDDING_DIMENSION');
    return vector;
   },controller.signal).finally(()=>{if(this.embeddings.get(key)===shared)this.embeddings.delete(key);});
   shared={controller,work,waiters:0};
   this.embeddings.set(key,shared);
  }
  const entry=shared;
  entry.waiters++;
  try{return await timing.measure('embedding',()=>waitForAbort(entry.work,budget.signal));}
  finally{
   if(--entry.waiters===0&&this.embeddings.get(key)===entry){
    this.embeddings.delete(key);
    entry.controller.abort(budget.signal.reason);
    budget.track(entry.work);
   }
  }
 }
 private async search(scope:Scope,input:RagQueryInput,timing:SearchQueryTiming,budget:RagRequestBudget):Promise<QueryResult>{
  const query=input.query?.trim();if(!query||query.length>2000)throw new DomainError(400,'RAG_QUERY_INVALID');
  if(input.assetMode&&!['ids','links'].includes(input.assetMode))throw new DomainError(400,'RAG_ASSET_MODE_INVALID');
  const sourceType=input.sourceType??'content_asset';if(!['content_asset','file'].includes(sourceType))throw new DomainError(400,'RAG_SOURCE_TYPE_INVALID');
  const isContentAsset=sourceType==='content_asset';const mode=isContentAsset?input.mode??'hybrid':'keyword';
  if(isContentAsset&&!['dense','keyword','hybrid'].includes(mode))throw new DomainError(400,'RAG_QUERY_MODE_INVALID');
  const topK=Math.min(50,Math.max(1,input.topK??10));
  const filters=input.filters;
  const timeField=filters?.timeField??'updated_at';
  const from=filters?.from?Date.parse(filters.from):undefined,to=filters?.to?Date.parse(filters.to):undefined;
  if(isContentAsset&&(!['created_at','updated_at'].includes(timeField)||[from,to].some(n=>n!==undefined&&!Number.isFinite(n))||(from!==undefined&&to!==undefined&&from>to)))throw new DomainError(400,'SEARCH_DATE_INVALID');
  if(isContentAsset&&filters?.assetKinds?.some(kind=>!assetKinds.includes(kind)))throw new DomainError(400,'SEARCH_ASSET_KIND_INVALID');
  const indexConfigured = Boolean(this.config.milvus.address || this.dependencies.index);
  let recallScope: RecallScope;
  if (isContentAsset) {
   await transaction(this.pool,tx=>assertScope(tx,scope),budget);
   if (!indexConfigured) {
    if(!this.config.kb.contentAssetEnabled)return {mode,query,results:[]};
    throw new DomainError(503,'RAG_SEARCH_UNAVAILABLE');
   }
   recallScope = { userId: scope.userId, accountWide: true };
  } else {
   const workspaceIds = await timing.measure('pg_scope', () => listDocumentWorkspaceIds(this.pool, scope, budget));
   if (!workspaceIds.length || (input.documentKey !== undefined && !input.documentKey.trim())) return { mode, query, results: [] };
   if (!indexConfigured) {
    const hasDocuments = await timing.measure('pg_scope', () => hasPublishedDocuments(this.pool, scope, input.documentKey, budget));
    if (!hasDocuments) return { mode, query, results: [] };
    throw new DomainError(503, 'RAG_SEARCH_UNAVAILABLE');
   }
   recallScope = { userId: scope.userId, workspaceIds };
  }
  const selected=snapshotForSource(this.config,sourceType,'markdown');
  const buildLookup = { sourceType, input, snapshot: selected };
  const filter: RecallFilter = {
   ...(input.documentKey ? { sourceIds: [input.documentKey] } : {}),
   ...(isContentAsset ? {
    ...(filters?.assetKinds?.length ? { assetKinds: filters.assetKinds } : {}),
    ...(from !== undefined || to !== undefined ? { time: { field: timeField, from, to } } : {}),
   } : { sourceTypes: documentSourceTypes }),
  };
  budget.check();
  const lease=this.acquireIndex(selected),index=lease.index;
  budget.afterWork(lease.release);
  const rerank=isContentAsset&&mode!=='keyword'?this.reranker():undefined;
  const reserve=selected.indexLayout==='sparse-v1'&&!rerank?Math.min(topK,10):0;
  const limit=Math.max(topK+reserve,mode==='keyword'?this.config.milvus.bm25Candidates:mode==='dense'?this.config.milvus.denseCandidates:this.config.milvus.hybridCandidates);
  const denseLimit=Math.max(topK+reserve,this.config.milvus.denseCandidates),keywordLimit=Math.max(topK+reserve,this.config.milvus.bm25Candidates);
  type Candidate = { hit: RecallHit; row: KbPublishedChunk; build: KbPublishedBuild };
   const runIndex=<T>(operation:()=>Promise<T>)=>budget.track(this.indexWork.run(operation,budget.signal));
   await timing.measure('index_ready',()=>runIndex(()=>index.ensureReady()));
   const prepareKeyword=mode!=='dense'?index.prepareKeywordSearch:undefined;
   const [vector,searchKeyword]=await Promise.all([
    mode==='keyword'?undefined:budget.track(this.embedQuery(scope,query,selected,timing,budget)),
    prepareKeyword?timing.measure('index_search',()=>runIndex(()=>index.prepareKeywordSearch!(query,{signal:budget.signal})))
     :(options:Parameters<KeywordIndex['searchKeyword']>[1])=>index.searchKeyword(query,options),
   ]);
   const recall = (kind: 'keyword' | 'dense', size: number) => timing.measure('index_search', () => runIndex(()=>{
    const options: SearchOptions = { scope: recallScope, filter, limit: size, signal:budget.signal };
    return kind === 'keyword' ? searchKeyword(options) : requireIndexKind(index,'hybrid').search(vector!,options);
   }));
   const requiresIndexedText = !isContentAsset && selected.indexLayout !== 'sparse-v1';
   let shortlist: Candidate[] = [];
   let recallLimit = limit, denseBudget = denseLimit, keywordBudget = keywordLimit;
   while (true) {
    budget.check();
    const branches = mode === 'hybrid' ? [['dense', denseBudget], ['keyword', keywordBudget]] as const : [[mode, recallLimit]] as const;
    const recalls = await Promise.all(branches.map(([kind, size]) => recall(kind, size)));
    const pointIds = [...new Set(recalls.flatMap(hits => hits.filter(hit => Number.isFinite(hit.score)).map(hit => hit.chunkKey)))];
    if (!pointIds.length) break;
    const matches = await timing.measure('pg_hydrate', () => listPublishedBuilds(this.pool, scope, { ...buildLookup, pointIds },budget));
    const byPoint = new Map(matches.map(build => [build.chunk!.point_id, build]));
    const eligible = recalls.map(hits => hits.filter(hit => {
     const chunk = byPoint.get(hit.chunkKey)?.chunk;
     return chunk && Number.isFinite(hit.score)
      && (hit.content === undefined ? !requiresIndexedText : digest(hit.content) === chunk.content_hash);
    }));
    const rankedHits = mode === 'hybrid' ? fuseRankedRecall(eligible, limit, this.config.milvus.rrfK)
     : eligible[0]!.sort((a,b) => b.score - a.score || a.chunkKey.localeCompare(b.chunkKey));
    const candidates = new Map<string, Candidate>();
    for (const hit of rankedHits) {
     if (candidates.has(hit.chunkKey)) continue;
     const build = byPoint.get(hit.chunkKey)!;
     candidates.set(hit.chunkKey, { hit, build, row: build.chunk! });
     if (candidates.size === limit) break;
    }
    shortlist = [...candidates.values()];
    // Retired or unpublished points can still occupy the head of the index.
    const canExpand = recalls.some((hits, i) => {
     const size = branches[i]![1];
     return size < maxRecallCandidates && hits.length >= size;
    });
    if (shortlist.length >= topK || !canExpand) break;
    recallLimit = Math.min(recallLimit * 2, maxRecallCandidates);
    denseBudget = Math.min(denseBudget * 2, maxRecallCandidates);
    keywordBudget = Math.min(keywordBudget * 2, maxRecallCandidates);
   }
   const byBuild=new Map<string,Candidate[]>();
   for(const candidate of shortlist){
    const {id}=candidate.build;
    const candidates=byBuild.get(id);
    if(candidates)candidates.push(candidate);
    else byBuild.set(id,[candidate]);
   }
   const loaded=new Set<string>(),evidence=new Map<string,{candidate:RagSearchCandidate;images:KbImage[]}>();
   const collect=(id:string,source:string)=>{
    let images:KbImage[]=[];
    if(/<kbimage\b/iu.test(source)){
     if(source.length<=maxImageScanChars)images=kbImages(source);
     else budget.imageLimited=true;
    }
    for(const {hit:h,row,build:b} of byBuild.get(id)??[]){
     if(row.source_start<0||row.source_end>source.length||row.source_start>=row.source_end)continue;
     const raw=source.slice(row.source_start,row.source_end);
     if(digest(raw)!==row.content_hash||(h.content!==undefined&&raw!==h.content))continue;
     // Own only the excerpt, since a substring can retain the entire source string in V8.
     const content=Buffer.from(raw).toString('utf8');
     const visibleImages=images.filter(image=>image.nodeStart<row.source_end&&image.nodeEnd>row.source_start);
     if(visibleImages.length>maxQueryImages)budget.imageLimited=true;
     evidence.set(row.point_id,{candidate:{chunkKey:row.point_id,documentKey:b.source_id,parentId:b.source_id,content,chunkIndex:row.ordinal,chunkCount:b.chunk_count,
      denseScore:mode==='dense'?h.score:0,keywordScore:mode==='keyword'?h.score:0,rrfScore:mode==='hybrid'?h.score:0,
      metadata:{buildId:b.id,sourceRevision:b.source_revision,contentAssetRevisionId:b.content_asset_revision_id,sourceStart:row.source_start,sourceEnd:row.source_end,part:isContentAsset?'raw':null}},
      images:visibleImages.slice(0,maxQueryImages).map(image=>({...image,alt:Buffer.from(image.alt.slice(0,512)).toString('utf8')}))});
    }
   };
   const hydrate=async(batch:Candidate[])=>timing.measure('pg_hydrate',async()=>{
    const groups:Array<{file:boolean;ids:string[]}>=[];
    for(const {build} of batch){
     if(loaded.has(build.id))continue;
     loaded.add(build.id);
     const file=build.source_type==='file',last=groups.at(-1);
     if(last?.file===file)last.ids.push(build.id);
     else groups.push({file,ids:[build.id]});
    }
    if(groups.length)await budget.track(this.originWork.run(async()=>{
     for(const {ids} of groups){
      budget.check();
      if(!budget.remainingOriginBytes()){budget.originLimited=true;break;}
      const bodies=await listPublishedBuilds(this.pool,scope,{...buildLookup,ids,bodyByteLimit:budget.remainingOriginBytes()},budget);
      for(const body of bodies)if(body.source_body!=null)budget.spendOrigin(Buffer.byteLength(body.source_body));
      const byId=new Map(bodies.map(body=>[body.id,body]));
      for(const id of ids){
       budget.check();
       const body=byId.get(id);if(!body)continue;
       if(body.source_body==null&&(body.source_bytes??0)>0){budget.originLimited=true;continue;}
       if(body.source_body==null&&!body.source_uri)continue;
       if(body.source_uri&&!budget.remainingOriginBytes()){budget.originLimited=true;continue;}
       try{
        const source=await readSourceBody(this.config,body.content_hash,{content:body.source_body,uri:body.source_uri},
         {signal:budget.signal,onBytes:bytes=>budget.spendOrigin(bytes)});
        budget.check();
        collect(id,source);
       }catch(error){
        const reason=error as {message?:string;code?:string;name?:string};
        if(!(error instanceof OriginBudgetError)&&reason?.message!=='KB_BODY_CHANGED'&&reason?.code!=='ENOENT'&&reason?.name!=='NoSuchKey')throw error;
       }
      }
     }
    },budget.signal));
    return batch.flatMap(({row})=>{const captured=evidence.get(row.point_id);return captured?[captured.candidate]:[];});
   });
   let ranked:RagSearchCandidate[]=[];
   let current=new Map<string,KbPublishedBuild>();
   const recheck=async()=>{
    const buildIds=[...new Set(ranked.map(c=>String(c.metadata!.buildId)))];
    current=new Map((buildIds.length?await timing.measure('pg_recheck',()=>listPublishedBuilds(this.pool,scope,{...buildLookup,ids:buildIds},budget)):[]).map(b=>[b.id,b]));
    ranked=ranked.filter(c=>current.get(String(c.metadata!.buildId))?.source_revision===c.metadata!.sourceRevision);
   };
   if(rerank&&shortlist.length){
    ranked=await hydrate(shortlist);
    if(ranked.length){
     const remaining=budget.remainingMs()-finalAuthorizationReserveMs;
     if(remaining>0){
      const adapter:RerankAdapter={rerank:(text,candidates,options)=>this.rerankWork.run(()=>rerank.rerank(text,candidates,options),options?.signal)};
      const result=await timing.measure('rerank',()=>rerankWithinBudget(adapter,query,ranked,Math.min(remaining,this.config.rag.contentAssetRerankBudgetMs),budget));
      ranked=result.candidates;
      if(result.fallback)timing.fallback=result.fallback;
     }else timing.fallback='timeout';
    }
    await recheck();
   }else{
    let offset=0;
    while(offset<shortlist.length&&ranked.length<topK){
     const count=topK-ranked.length;
     ranked.push(...await hydrate(shortlist.slice(offset,offset+count)));
     offset+=count;
     await recheck();
    }
   }
   // Only final, rechecked topK chunks can request images. UUIDs stay in the
   // evidence; expiring URLs are a separate view, never rerank input or offsets.
   if(!ranked.length&&budget.originLimited)throw unavailable();
   const requests=new Map<string,RagImageRequest>();
   const selectedChunks=ranked.slice(0,topK).map(c=>{
    const build=current.get(String(c.metadata!.buildId))!;
    const start=Number(c.metadata!.sourceStart),end=Number(c.metadata!.sourceEnd);
    const images=(evidence.get(c.chunkKey)?.images??[]).flatMap(image=>{
     const request={sourceType:build.source_type,sourceId:build.source_id,...(build.workspace_id?{workspaceId:build.workspace_id}:{}),sourceRevision:build.source_revision,resourceId:image.resourceId};
     const key=ragImageKey(request);
     if(!requests.has(key)&&requests.size===maxQueryImages){budget.imageLimited=true;return [];}
     requests.set(key,request);return [{image,request}];
    });
    return {c,build,start,end,images};
   });
   let links:ReadonlyMap<string,RagImageLink>=new Map();
   const resolveImages=this.dependencies.resolveImages;
   if(input.assetMode==='links'&&requests.size&&resolveImages){
    const previewMs=Math.min(250,budget.remainingMs()-finalAuthorizationReserveMs);
    if(previewMs>0){
     const signal=AbortSignal.any([budget.signal,AbortSignal.timeout(previewMs)]);
     const previewDeadline=performance.now()+previewMs;
     const preview:RagImageBudget={signal,remainingMs:()=>Math.min(budget.remainingMs(),Math.max(0,Math.ceil(previewDeadline-performance.now()))),
      remainingOriginBytes:()=>budget.remainingOriginBytes(),spendOrigin:bytes=>budget.spendOrigin(bytes)};
     try{
      const work=this.previewWork.run(()=>this.originWork.run(()=>resolveImages(scope,[...requests.values()],preview),signal),signal);
      links=await timing.measure('images',()=>waitForAbort(budget.track(work),signal));
     }
     catch{budget.imageLimited=true;budget.check();}
     await recheck();
    }else budget.imageLimited=true;
   }
   const authorized=new Set(ranked.map(candidate=>candidate.chunkKey));
   const results=selectedChunks.filter(({c})=>authorized.has(c.chunkKey)).map(({c,build,start,end,images})=>{
    const replacements=new Map(images.flatMap(({image,request})=>{const link=links.get(ragImageKey(request));return link?[[image.resourceId,link.url] as const]:[];}));
    const localImages=images.map(({image})=>image).filter(image=>image.nodeStart>=start&&image.nodeEnd<=end).map(image=>({...image,nodeStart:image.nodeStart-start,nodeEnd:image.nodeEnd-start,contentStart:image.contentStart-start,contentEnd:image.contentEnd-start}));
    return {...c,chunkId:c.chunkKey,sourceType:build.source_type,sourceRevision:c.metadata!.sourceRevision,sourceStart:start,sourceEnd:end,part:isContentAsset?'raw':null,revisionId:isContentAsset?build.content_asset_revision_id:c.metadata!.sourceRevision,...(isContentAsset?{partRevisionId:c.metadata!.sourceRevision}:{}),
     images:images.map(({image,request})=>({resourceId:request.resourceId,alt:image.alt,sourceStart:image.nodeStart,sourceEnd:image.nodeEnd,...links.get(ragImageKey(request))})),
     ...(input.assetMode==='links'?{displayMarkdown:renderKbImages(c.content,localImages,replacements)}:{}),evidence:{child:c.content},context:null};
   });
   return {mode,query,results};
 }
}
