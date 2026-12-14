import type pg from 'pg';
import type {AppConfig} from '../../config/config.js';
import {DomainError,type Scope} from '../identity/store.js';
import {snapshotForSource,kbEmbedding,kbTokenizer,knowledgeIndex,type IndexFactory} from '../kb/profile.js';
import {contentAssetSearchCursor,documentSourceTypes,hasPublishedDocuments,listAssetRecallSourceIds,listDocumentWorkspaceIds,listPublishedBuilds,type KbBuildFilters,type KbPublishedBuild} from '../kb/read.js';
import type {KbSourceType,KbSnapshot} from '../kb/types.js';
import type {HybridIndex,KeywordIndex,RecallFilter,RecallScope,SearchOptions} from '../../lib/search-index/types.js';
import {requireIndexKind} from '../../lib/search-index/factory.js';
import {digest} from '../../lib/crypto.js';
import type {EmbeddingClient} from '../../integrations/embedding.js';
import {HttpRerankAdapter,MockRerankAdapter,rerankWithinBudget,fuseRankedRecall,type RerankAdapter,type RagSearchCandidate} from './search.js';
import {SearchQueryTiming} from './query-timing.js';
import { assetKinds } from '../../contracts/asset-kind.js';
import {renderKbImages,type KbImage} from '../../lib/kb-images.js';
import {waitForAbort,WorkGate,WorkQueueFullError} from '../../lib/work-gate.js';
import {defaultRagQueryLimits,finalAuthorizationReserveMs,maxQueryImages,RagDeadlineError,RagRequestBudget,type RagQueryLimits} from './query-budget.js';
import {RagEvidence,type ProvenCandidate,type RankedCandidate,type SearchUnit} from './query-evidence.js';
import {RecallWindows,type RecallKind,type RecallStop} from './recall-window.js';
export type RagQueryMode='keyword'|'dense'|'hybrid';
export interface RagQueryInput extends KbBuildFilters {query:string;mode?:RagQueryMode;sourceType?:'content_asset'|'file';topK?:number;assetMode?:'ids'|'links';}
export interface RagImageRequest{sourceType:KbSourceType;sourceId:string;workspaceId?:string;sourceRevision:string;resourceId:string;}
export interface RagImageLink{url:string;expiresAt:string;}
export const ragImageKey=(image:RagImageRequest)=>JSON.stringify([image.sourceType,image.sourceId,image.workspaceId,image.sourceRevision,image.resourceId]);
export interface RagImageBudget {signal:AbortSignal;remainingMs():number;remainingOriginBytes():number;spendOrigin(bytes:number):void;}
export interface RagQueryDependencies{embedding?:EmbeddingClient;index?:IndexFactory;rerank?:RerankAdapter;limits?:Partial<RagQueryLimits>;resolveImages?:(scope:Scope,images:RagImageRequest[],budget?:RagImageBudget)=>Promise<ReadonlyMap<string,RagImageLink>>;}
interface QueryResult {mode:RagQueryMode;query:string;results:Array<Record<string,unknown>>;}
interface SearchMatch {candidate:RagSearchCandidate;build:KbPublishedBuild;images:KbImage[];}
interface SearchPage {mode:RagQueryMode;query:string;matches:SearchMatch[];links?:ReadonlyMap<string,RagImageLink>;}
export interface AssetSearchMatch {id:string;revisionId:string;title:string;updatedAt:Date;score:number;}
interface SharedEmbedding {controller:AbortController;work:Promise<number[]>;waiters:number;}
const unavailable=(error?:unknown)=>new DomainError(503,'RAG_SEARCH_UNAVAILABLE',false,{cause:error});

function imageReferences(matches:SearchMatch[],budget:RagRequestBudget){
 const requests=new Map<string,RagImageRequest>();
 const selected=matches.map(({candidate,build,images})=>{
  const references=images.flatMap(image=>{
   const request={sourceType:build.source_type,sourceId:build.source_id,...(build.workspace_id?{workspaceId:build.workspace_id}:{}),
    sourceRevision:build.source_revision,resourceId:image.resourceId};
   const key=ragImageKey(request);
   if(!requests.has(key)&&requests.size===maxQueryImages){budget.imageLimited=true;return [];}
   requests.set(key,request);
   return [{image,request}];
  });
  return {candidate,build,references};
 });
 return {requests,selected};
}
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
  return this.withRequest(scope,timing,signal,async budget=>{
   const {mode,query,matches,links}=await this.search(scope,input,timing,budget,'chunk');
   const {selected}=imageReferences(matches,budget);
   const results=selected.map(({candidate,build,references})=>{
    const start=Number(candidate.metadata!.sourceStart),end=Number(candidate.metadata!.sourceEnd);
    const isAsset=build.source_type==='content_asset';
    const replacements=new Map(references.flatMap(({image,request})=>{
     const link=links?.get(ragImageKey(request));return link?[[image.resourceId,link.url] as const]:[];
    }));
    const localImages=references.map(({image})=>image).filter(image=>image.nodeStart>=start&&image.nodeEnd<=end)
     .map(image=>({...image,nodeStart:image.nodeStart-start,nodeEnd:image.nodeEnd-start,contentStart:image.contentStart-start,contentEnd:image.contentEnd-start}));
    return {...candidate,chunkId:candidate.chunkKey,sourceType:build.source_type,sourceRevision:build.source_revision,sourceStart:start,sourceEnd:end,
     part:isAsset?'raw':null,revisionId:isAsset?build.content_asset_revision_id:build.source_revision,...(isAsset?{partRevisionId:build.source_revision}:{}),
     images:references.map(({image,request})=>({resourceId:request.resourceId,alt:image.alt,sourceStart:image.nodeStart,sourceEnd:image.nodeEnd,...links?.get(ragImageKey(request))})),
     ...(input.assetMode==='links'?{displayMarkdown:renderKbImages(candidate.content,localImages,replacements)}:{}),evidence:{child:candidate.content},context:null};
   });
   return {mode,query,results};
  });
 }
 searchAssets(scope:Scope,input:(Pick<RagQueryInput,'query'|'topK'|'filters'>&{mode:'keyword'|'hybrid'})|undefined,
  timing:SearchQueryTiming,signal?:AbortSignal):Promise<{results:AssetSearchMatch[];contentCursor:string}>{
  return this.withRequest(scope,timing,signal,async budget=>{
   const page=input&&await this.search(scope,{...input,sourceType:'content_asset'},timing,budget,'asset');
   const matches=page?.matches??[];
   const contentCursor=matches[0]?.build.asset_cursor??
    await timing.measure('pg_recheck',()=>contentAssetSearchCursor(this.pool,scope,budget));
   return {contentCursor,results:matches.map(({build,candidate})=>({
    id:build.source_id,revisionId:build.content_asset_revision_id!,title:build.asset_title!,updatedAt:build.asset_updated_at!,
    score:candidate.rerankScore??(page?.mode==='hybrid'?candidate.rrfScore:candidate.keywordScore),
   }))};
  });
 }
 private async withRequest<T>(scope:Scope,timing:SearchQueryTiming,signal:AbortSignal|undefined,run:(budget:RagRequestBudget)=>Promise<T>):Promise<T>{
  const budget=new RagRequestBudget(timing.startedAt,this.limits,signal,this.shutdown.signal);
  let release:(()=>void)|undefined;
  const work=(async()=>{
   budget.check();
   release=await timing.measure('admission',()=>this.admissions.acquire(scope.userId,budget.signal));
   budget.check();
   const value=await run(budget);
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
   if(timing.recallStop==='window')timing.limited('recall_window');
   if(timing.recallStop==='source_budget'||timing.recallStop==='time_reserve')timing.limited('recall_budget');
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
 private async search(scope:Scope,input:RagQueryInput,timing:SearchQueryTiming,budget:RagRequestBudget,unit:SearchUnit):Promise<SearchPage>{
  const query=input.query?.trim();if(!query||query.length>2000)throw new DomainError(400,'RAG_QUERY_INVALID');
  if(input.assetMode&&!['ids','links'].includes(input.assetMode))throw new DomainError(400,'RAG_ASSET_MODE_INVALID');
  const sourceType=input.sourceType??'content_asset';if(!['content_asset','file'].includes(sourceType))throw new DomainError(400,'RAG_SOURCE_TYPE_INVALID');
  const isAsset=sourceType==='content_asset',mode=isAsset?input.mode??'hybrid':'keyword';
  if(isAsset&&!['dense','keyword','hybrid'].includes(mode))throw new DomainError(400,'RAG_QUERY_MODE_INVALID');
  const topK=Math.min(50,Math.max(1,input.topK??10)),filters=input.filters;
  const timeField=filters?.timeField??'updated_at';
  const from=filters?.from?Date.parse(filters.from):undefined,to=filters?.to?Date.parse(filters.to):undefined;
  if(isAsset&&(!['created_at','updated_at'].includes(timeField)||[from,to].some(n=>n!==undefined&&!Number.isFinite(n))||(from!==undefined&&to!==undefined&&from>to)))throw new DomainError(400,'SEARCH_DATE_INVALID');
  if(isAsset&&filters?.assetKinds?.some(kind=>!assetKinds.includes(kind)))throw new DomainError(400,'SEARCH_ASSET_KIND_INVALID');
  const indexConfigured=Boolean(this.config.milvus.address||this.dependencies.index);
  let recallScope:RecallScope, sourceIds:string[]|undefined;
  if(isAsset){
   sourceIds=await timing.measure('pg_scope',()=>listAssetRecallSourceIds(this.pool,scope,input,this.limits.assetFilterBytes,budget));
   timing.recallScope=sourceIds?(sourceIds.length?'source_ids':'empty'):'account';
   if(sourceIds?.length===0)return {mode,query,matches:[]};
   if(!indexConfigured){
    if(!this.config.kb.contentAssetEnabled)return {mode,query,matches:[]};
    throw unavailable();
   }
   recallScope={userId:scope.userId,accountWide:true};
  }else{
   const workspaceIds=await timing.measure('pg_scope',()=>listDocumentWorkspaceIds(this.pool,scope,budget));
   timing.recallScope=workspaceIds.length?'workspace':'empty';
   if(!workspaceIds.length||(input.documentKey!==undefined&&!input.documentKey.trim()))return {mode,query,matches:[]};
   if(!indexConfigured){
    const hasDocuments=await timing.measure('pg_scope',()=>hasPublishedDocuments(this.pool,scope,input.documentKey,budget));
    if(!hasDocuments)return {mode,query,matches:[]};
    throw unavailable();
   }
   recallScope={userId:scope.userId,workspaceIds};
  }
  const selected=snapshotForSource(this.config,sourceType,'markdown');
  const buildLookup={sourceType,input,snapshot:selected};
  // A complete ID filter bounds the number of distinct assets we can return,
  // even when one of the selected assets fills every chunk window.
  const availableAssets=unit==='asset'?sourceIds?.length:undefined;
  const required=Math.min(topK,availableAssets??topK);
  // Mutable updated_at can lag in Milvus after an edit. PG is authoritative for
  // that range, even when a large eligible set requires account-wide recall.
  const filter:RecallFilter=sourceIds?{sourceIds}:{
   ...(input.documentKey?{sourceIds:[input.documentKey]}:{}),
   ...(isAsset?{
    ...(filters?.assetKinds?.length?{assetKinds:filters.assetKinds}:{}),
    ...(timeField==='created_at'&&(from!==undefined||to!==undefined)?{time:{field:timeField,from,to}}:{}),
   }:{sourceTypes:documentSourceTypes}),
  };
  budget.check();
  const lease=this.acquireIndex(selected),index=lease.index;
  budget.afterWork(lease.release);
  const rerank=isAsset&&mode!=='keyword'?this.reranker():undefined;
  const reserve=selected.indexLayout==='sparse-v1'&&!rerank?Math.min(required,10):0;
  const tuning=this.config.milvus;
  const denseSize=Math.max(required+reserve,tuning.denseCandidates),keywordSize=Math.max(required+reserve,tuning.bm25Candidates);
  const windows=new RecallWindows(mode==='hybrid'?[{kind:'dense',size:denseSize},{kind:'keyword',size:keywordSize}]
   :[{kind:mode,size:mode==='dense'?denseSize:keywordSize}]);
  const runIndex=<T>(operation:()=>Promise<T>)=>budget.track(this.indexWork.run(operation,budget.signal));
  await timing.measure('index_ready',()=>runIndex(()=>index.ensureReady()));
  const prepareKeyword=mode!=='dense'?index.prepareKeywordSearch:undefined;
  const [vector,searchKeyword]=await Promise.all([
   mode==='keyword'?undefined:budget.track(this.embedQuery(scope,query,selected,timing,budget)),
   prepareKeyword?timing.measure('index_search',()=>runIndex(()=>prepareKeyword.call(index,query,{signal:budget.signal})))
    :(options:SearchOptions)=>index.searchKeyword(query,options),
  ]);
  const recall=(kind:RecallKind,size:number)=>timing.measure('index_search',()=>runIndex(()=>{
   const options:SearchOptions={scope:recallScope,filter,limit:size,signal:budget.signal};
   return kind==='keyword'?searchKeyword(options):requireIndexKind(index,'hybrid').search(vector!,options);
  }));
  const requiresIndexedText=!isAsset&&selected.indexLayout!=='sparse-v1';
  const checkedPoints=new Map<string,KbPublishedBuild|undefined>(),excluded=new Set<string>();
  const advance=async()=>{
   budget.check();
   const stop=await windows.advance(recall);
   timing.recallRounds=windows.rounds;
   timing.recallCandidates=windows.requestedCandidates;
   if(stop)return stop;
   const unseen=new Set<string>();
   for(const hits of windows.hits())for(const hit of hits){
    if(Number.isFinite(hit.score)&&!checkedPoints.has(hit.chunkKey))unseen.add(hit.chunkKey);
   }
   if(unseen.size){
    const rows=await timing.measure('pg_hydrate',()=>listPublishedBuilds(this.pool,scope,{...buildLookup,pointIds:[...unseen]},budget));
    for(const id of unseen)checkedPoints.set(id,undefined);
    for(const build of rows)if(build.chunk&&unseen.has(build.chunk.point_id))checkedPoints.set(build.chunk.point_id,build);
   }
  };
  const orderedCandidates=():RankedCandidate[]=>{
   const branches=windows.hits().map(hits=>hits.filter(hit=>{
    const build=checkedPoints.get(hit.chunkKey),chunk=build?.chunk;
    return build&&chunk&&!excluded.has(build.id)&&Number.isFinite(hit.score)
     &&(hit.content===undefined?!requiresIndexedText:digest(hit.content)===chunk.content_hash);
   }));
   const count=branches.reduce((total,branch)=>total+branch.length,0);
   const ordered=mode==='hybrid'?fuseRankedRecall(branches,count,tuning.rrfK)
    :branches[0]!.sort((a,b)=>b.score-a.score||a.chunkKey.localeCompare(b.chunkKey));
   const seen=new Set<string>();
   return ordered.flatMap(hit=>{
    if(seen.has(hit.chunkKey))return [];
    seen.add(hit.chunkKey);
    const build=checkedPoints.get(hit.chunkKey)!;
    return [{hit,build,row:build.chunk!}];
   });
  };
  const evidence=new RagEvidence(this.config,budget,unit,(ids,bodyByteLimit)=>
   listPublishedBuilds(this.pool,scope,{...buildLookup,ids,bodyByteLimit},budget),
   read=>budget.track(this.originWork.run(read,budget.signal)));
  const asMatch=({hit,build,row,content,images}:ProvenCandidate):SearchMatch=>({
   build,images,candidate:{chunkKey:row.point_id,documentKey:build.source_id,parentId:build.source_id,content,chunkIndex:row.ordinal,chunkCount:build.chunk_count,
    denseScore:mode==='dense'?hit.score:0,keywordScore:mode==='keyword'?hit.score:0,rrfScore:mode==='hybrid'?hit.score:0,
    metadata:{buildId:build.id,sourceRevision:build.source_revision,contentAssetRevisionId:build.content_asset_revision_id,sourceStart:row.source_start,sourceEnd:row.source_end,part:isAsset?'raw':null}},
  });
  const recheck=async(matches:SearchMatch[])=>{
   if(!matches.length)return [];
   const ids=[...new Set(matches.map(match=>match.build.id))];
   const current=new Map((await timing.measure('pg_recheck',()=>listPublishedBuilds(this.pool,scope,
    {...buildLookup,ids,...(unit==='asset'?{assetView:true}: {})},budget))).map(build=>[build.id,build]));
   return matches.flatMap(match=>{
    const fresh=current.get(match.build.id);
    if(!fresh||fresh.source_revision!==match.build.source_revision||fresh.content_hash!==match.build.content_hash){
     excluded.add(match.build.id);return [];
    }
    return [{...match,build:fresh,candidate:{...match.candidate,
     metadata:{...match.candidate.metadata,contentAssetRevisionId:fresh.content_asset_revision_id}}}];
   });
  };
  await advance();
  let recallEnded:RecallStop|undefined;
  const recallLimit=():RecallStop|undefined=>{
   if(budget.remainingMs()<=finalAuthorizationReserveMs)return 'time_reserve';
   if(!budget.remainingOriginBytes())return 'origin_bytes';
   if(evidence.sourceLimited)return 'source_budget';
   return recallEnded;
  };
  const fill=async(wanted:number):Promise<SearchMatch[]>=>{
   const target=Math.min(wanted,availableAssets??wanted);
   for(;;){
    const ranked=orderedCandidates();
    const prepared=await timing.measure('pg_hydrate',()=>evidence.prepare(ranked,target));
    if(prepared.length<required&&!recallLimit()){
     recallEnded=await advance();
     if(!recallEnded)continue;
    }
    // Finalize only when this batch can be used or recall has reached a limit.
    const checked=await recheck(prepared.map(asMatch));
    if(checked.length>=required){timing.recallStop='satisfied';return checked;}
    if(checked.length<prepared.length&&budget.remainingMs()>finalAuthorizationReserveMs)continue;
    timing.recallStop=recallLimit();
    return checked;
   }
  };
  let matches=await fill(rerank?Math.max(required,mode==='hybrid'?tuning.hybridCandidates:denseSize):required);
  if(rerank&&matches.length){
   const remaining=budget.remainingMs()-finalAuthorizationReserveMs;
   if(remaining>0){
    const adapter:RerankAdapter={rerank:(text,candidates,options)=>this.rerankWork.run(()=>rerank.rerank(text,candidates,options),options?.signal)};
    const result=await timing.measure('rerank',()=>rerankWithinBudget(adapter,query,matches.map(match=>match.candidate),
     Math.min(remaining,this.config.rag.contentAssetRerankBudgetMs),budget));
    if(result.fallback)timing.fallback=result.fallback;
    const byPoint=new Map(matches.map(match=>[match.candidate.chunkKey,match]));
    const checked=await recheck(result.candidates.map(candidate=>({...byPoint.get(candidate.chunkKey)!,candidate})));
    // Refill in the original scoring space if publication changed during rerank.
    matches=checked.length<required&&checked.length<matches.length?await fill(required):checked;
   }else timing.fallback='timeout';
  }
  let links:ReadonlyMap<string,RagImageLink>|undefined;
  const resolveImages=this.dependencies.resolveImages;
  if(unit==='chunk'&&input.assetMode==='links'&&resolveImages){
   const {requests}=imageReferences(matches.slice(0,required),budget);
   if(requests.size){
    const previewMs=Math.min(250,budget.remainingMs()-finalAuthorizationReserveMs);
    if(previewMs>0){
     const signal=AbortSignal.any([budget.signal,AbortSignal.timeout(previewMs)]),deadline=performance.now()+previewMs;
     const preview:RagImageBudget={signal,remainingMs:()=>Math.min(budget.remainingMs(),Math.max(0,Math.ceil(deadline-performance.now()))),
      remainingOriginBytes:()=>budget.remainingOriginBytes(),spendOrigin:bytes=>budget.spendOrigin(bytes)};
     try{
      const work=this.previewWork.run(()=>this.originWork.run(()=>resolveImages(scope,[...requests.values()],preview),signal),signal);
      links=await timing.measure('images',()=>waitForAbort(budget.track(work),signal));
     }catch{budget.imageLimited=true;budget.check();}
     const checked=await recheck(matches);
     const needed=Math.min(matches.length,required);
     if(checked.length<needed){
      const replacements=await fill(required);
      // Image resolution runs once. New evidence still carries its image IDs.
      matches=replacements;
     }else matches=checked;
    }else budget.imageLimited=true;
   }
  }
  if(!matches.length&&budget.originLimited)throw unavailable();
  return {mode,query,matches:matches.slice(0,required),links};
 }
}
