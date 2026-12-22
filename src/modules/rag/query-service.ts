import type pg from 'pg';
import type {AppConfig} from '../../config/config.js';
import {assertScope,DomainError,transaction,type Scope} from '../identity/store.js';
import {MilvusError,milvusOperationGate} from '../../integrations/search-index/milvus.js';
import {snapshotForSource,kbEmbedding,kbTokenizer,knowledgeIndex,type IndexFactory} from '../kb/profile.js';
import {contentAssetSearchCursor,documentSourceTypes,hasPublishedDocuments,hydrateFileAssetDocuments,listAssetRecallSources,listAssetTitleMatches,listDocumentWorkspaceIds,listFileAssetDocumentPage,listPublishedBuilds,type KbBuildFilters,type KbPublishedBuild} from '../kb/read.js';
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
import {defaultRagQueryLimits,maxQueryImages,RagDeadlineError,RagRequestBudget,type RagQueryLimits} from './query-budget.js';
import {readQueryExcerpts,type EvidenceContext,type RankedCandidate,type SearchUnit} from './query-evidence.js';
import {RecallWindows,type RecallKind} from './recall-window.js';
import { fileDocumentStore } from '../file-documents/repository.js';
export type RagQueryMode='keyword'|'dense'|'hybrid';
export interface RagQueryInput extends KbBuildFilters {query:string;mode?:RagQueryMode;sourceType?:'content_asset'|'file';topK?:number;assetMode?:'ids'|'links';}
export interface RagImageRequest{sourceType:KbSourceType;sourceId:string;workspaceId?:string;sourceRevision:string;resourceId:string;}
export interface RagImageLink{url:string;expiresAt:string;}
export const ragImageKey=(image:RagImageRequest)=>JSON.stringify([image.sourceType,image.sourceId,image.workspaceId,image.sourceRevision,image.resourceId]);
export interface RagImageBudget {signal:AbortSignal;remainingMs():number;remainingOriginBytes():number;spendOrigin(bytes:number):void;}
export interface RagQueryDependencies{embedding?:EmbeddingClient;index?:IndexFactory;rerank?:RerankAdapter;limits?:Partial<RagQueryLimits>;resolveImages?:(scope:Scope,images:RagImageRequest[],budget?:RagImageBudget)=>Promise<ReadonlyMap<string,RagImageLink>>;}
interface QueryResult {mode:RagQueryMode;query:string;results:Array<Record<string,unknown>>;}
interface SearchMatch {fileKeyword?:boolean; candidate:RagSearchCandidate;build:KbPublishedBuild;images:KbImage[];context?:EvidenceContext;}
interface SearchPage {mode:RagQueryMode;query:string;matches:SearchMatch[];links?:ReadonlyMap<string,RagImageLink>;}
export interface AssetSearchMatch {matchMode?:'keyword'; id:string;revisionId:string;title:string;updatedAt:Date;score:number;staleSource:boolean;}
interface SharedEmbedding {controller:AbortController;work:Promise<number[]>;waiters:number;}
const unavailable=(error?:unknown)=>new DomainError(503,'RAG_SEARCH_UNAVAILABLE',false,{cause:error});

function imageReferences(matches:SearchMatch[],budget:RagRequestBudget){
 const requests=new Map<string,RagImageRequest>();
 const selected=matches.map(({candidate,build,images,context})=>{
  const references=images.flatMap(image=>{
   const request={sourceType:build.source_type,sourceId:build.source_id,...(build.workspace_id?{workspaceId:build.workspace_id}:{}),
    sourceRevision:build.source_revision,resourceId:image.resourceId};
   const key=ragImageKey(request);
   if(!requests.has(key)&&requests.size===maxQueryImages){budget.imageLimited=true;return [];}
   requests.set(key,request);
   return [{image,request}];
  });
  return {candidate,build,references,context};
 });
 return {requests,selected};
}
function mergeAssetRanks(standard:RankedCandidate[],files:RankedCandidate[],k:number):RankedCandidate[] {
 if(!files.length)return standard;
 const rows=new Map([...standard,...files].map(row=>[row.hit.chunkKey,row]));
 return fuseRankedRecall([standard.map(row=>row.hit),files.map(row=>row.hit)],rows.size,k)
  .map(hit=>({...rows.get(hit.chunkKey)!,hit}));
}

export class RagQueryService {
 private indexes=new Map<string,{target:string;index:HybridIndex|KeywordIndex;active:number;revision:number;retired:boolean}>();
 private readonly limits:RagQueryLimits;
 private readonly admissions:WorkGate;
 private readonly originWork:WorkGate;
 private readonly embeddingWork:WorkGate;
 private readonly rerankWork:WorkGate;
 private readonly previewWork:WorkGate;
 private readonly embeddings=new Map<string,SharedEmbedding>();
 private readonly draining=new Set<Promise<void>>();
 private readonly shutdown=new AbortController();
 constructor(private readonly pool:pg.Pool,private readonly config:AppConfig,private readonly dependencies:RagQueryDependencies={}){
  this.limits={...defaultRagQueryLimits,...dependencies.limits};
  const {active,queued,perUserActive,perUserQueued,originConcurrency,embeddingConcurrency,rerankConcurrency,previewConcurrency}=this.limits;
  this.admissions=new WorkGate(active,queued,perUserActive,perUserQueued);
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
  milvusOperationGate(this.config);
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
   const results=selected.map(({candidate,build,references,context})=>{
    const start=Number(candidate.metadata!.sourceStart),end=Number(candidate.metadata!.sourceEnd);
    const isAsset=build.source_type==='content_asset';
    const replacements=new Map(references.flatMap(({image,request})=>{
     const link=links?.get(ragImageKey(request));return link?[[image.resourceId,link.url] as const]:[];
    }));
    const localImages=references.map(({image})=>image).filter(image=>image.nodeStart>=start&&image.nodeEnd<=end)
     .map(image=>({...image,nodeStart:image.nodeStart-start,nodeEnd:image.nodeEnd-start,contentStart:image.contentStart-start,contentEnd:image.contentEnd-start}));
    return {...candidate,chunkId:candidate.chunkKey,sourceType:build.source_type,sourceRevision:build.source_revision,sourceStart:start,sourceEnd:end,
     part:isAsset?'raw':null,revisionId:isAsset?build.content_asset_revision_id:build.source_revision,
     ...(isAsset?{partRevisionId:build.source_revision,title:build.asset_title}:{}),
     images:references.map(({image,request})=>({resourceId:request.resourceId,alt:image.alt,sourceStart:image.nodeStart,sourceEnd:image.nodeEnd,...links?.get(ragImageKey(request))})),
     ...(input.assetMode==='links'?{displayMarkdown:renderKbImages(candidate.content,localImages,replacements)}:{}),evidence:{child:candidate.content},context:context??null};
   });
   return {mode,query,results};
  });
 }
 searchAssets(scope:Scope,input:(Pick<RagQueryInput,'query'|'topK'|'filters'>&{mode:'keyword'|'hybrid'})|undefined,
  timing:SearchQueryTiming,signal?:AbortSignal):Promise<{results:AssetSearchMatch[];contentCursor:string;mode?:'keyword'|'hybrid'}>{
  return this.withRequest(scope,timing,signal,async budget=>{
   const page=input&&await this.search(scope,{...input,sourceType:'content_asset'},timing,budget,'asset');
   const matches=page?.matches??[];
   const titles=input?await timing.measure('pg_scope',()=>listAssetTitleMatches(this.pool,scope,input,budget)):[];
   const contentCursor=titles[0]?.cursor??matches[0]?.build.asset_cursor??
    await timing.measure('pg_scope',()=>contentAssetSearchCursor(this.pool,scope,budget));
   const bodyMatches=matches.map(({build,candidate,fileKeyword})=>({
    ...(fileKeyword?{matchMode:'keyword' as const}:{}),
    id:build.source_id,revisionId:build.content_asset_revision_id!,title:build.asset_title!,updatedAt:build.asset_updated_at!,staleSource:build.asset_stale_source===true,
    score:candidate.rerankScore??(page?.mode==='hybrid'?candidate.rrfScore:candidate.keywordScore),
   }));
   const ids=new Set(titles.map(row=>row.id));
   const results=[...titles.map(({id,revisionId,title,updatedAt})=>({
     id,revisionId,title,updatedAt,score:1,staleSource:false,matchMode:'keyword' as const,
   })),...bodyMatches.filter(row=>!ids.has(row.id))].slice(0,Math.min(30,Math.max(1,input?.topK??10)));
   return {contentCursor,mode:page?.mode==='keyword'?'keyword':input?.mode,results};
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
   if(error instanceof WorkQueueFullError || error instanceof MilvusError && error.code==='MILVUS_BUSY')timing.limited('overload');
   else if(error instanceof RagDeadlineError)timing.limited('deadline');
   else if(signal?.aborted)timing.limited('disconnect');
   if(error instanceof DomainError)throw error;
   throw unavailable(error);
  }finally{
   if(budget.originLimited)timing.limited('origin_bytes');
   if(budget.imageLimited)timing.limited('images');
   if(timing.recallStop==='window')timing.limited('recall_window');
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
  const isAsset=sourceType==='content_asset';
  let mode:RagQueryMode=isAsset?input.mode??'hybrid':'keyword';
  if(isAsset&&!['dense','keyword','hybrid'].includes(mode))throw new DomainError(400,'RAG_QUERY_MODE_INVALID');
  const topK=Math.min(50,Math.max(1,input.topK??10)),filters=input.filters;
  const timeField=filters?.timeField??'updated_at';
  const from=filters?.from?Date.parse(filters.from):undefined,to=filters?.to?Date.parse(filters.to):undefined;
  if(isAsset&&(!['created_at','updated_at'].includes(timeField)||[from,to].some(n=>n!==undefined&&!Number.isFinite(n))||(from!==undefined&&to!==undefined&&from>to)))throw new DomainError(400,'SEARCH_DATE_INVALID');
  if(isAsset&&filters?.assetKinds?.some(kind=>!assetKinds.includes(kind)))throw new DomainError(400,'SEARCH_ASSET_KIND_INVALID');
  const indexConfigured=Boolean(this.config.milvus.address||this.dependencies.index);
  const kinds=filters?.assetKinds?.length?filters.assetKinds:assetKinds;
  const otherKinds=kinds.filter(kind=>kind!=='file');
  let recallScope:RecallScope, sources:Awaited<ReturnType<typeof listAssetRecallSources>>;
  const splitAssets=isAsset&&Boolean(this.config.manticore);
  if(splitAssets&&!otherKinds.length&&mode==='hybrid')mode='keyword';
  if(isAsset){
   sources=await timing.measure('pg_scope',()=>listAssetRecallSources(this.pool,scope,input,this.limits.assetFilterBytes,budget));
   timing.recallScope=sources?(sources.length?'source_ids':'empty'):'account';
   if(sources?.length===0)return {mode,query,matches:[]};
   if(!indexConfigured&&!splitAssets){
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
  const fileKinds=splitAssets&&kinds.includes('file');
  const fileIds=sources?.filter(row=>row.kind==='file').map(row=>row.id);
  const otherIds=sources?.filter(row=>!splitAssets||row.kind!=='file').map(row=>row.id);
  const files=fileKinds && mode!=='dense' && fileIds?.length!==0;
  const other=!splitAssets || (otherKinds.length>0 && otherIds?.length!==0);
  if(!other&&!files)return {mode,query,matches:[]};
  if(!other)mode='keyword';
  if(other&&!indexConfigured)throw unavailable();
  const selected=snapshotForSource(this.config,sourceType,'markdown');
  const rerank=other&&isAsset&&mode!=='keyword'?this.reranker():undefined;
  const time=isAsset&&timeField==='created_at'&&(from!==undefined||to!==undefined)?{field:timeField,from,to}:undefined;
  const request={sourceType,recallScope,query,topK,time};
  const [standard,documents]=await Promise.all([
   other?this.recallTarget(scope,timing,budget,unit,{...request,selected,mode,rerank,sourceIds:otherIds,
    input:splitAssets?{...input,filters:{...filters,assetKinds:otherKinds}}:input}):[],
   files?this.recallFileAssets(scope,timing,budget,unit,{...input,filters:{...filters,assetKinds:['file']}},query,topK):[],
  ]);
  // Fuse the two independently ranked stores, not the incomparable raw scores.
  // A file never needs two votes to compete with a dense + sparse Milvus hit.
  const filePoints=new Map(documents.map(({hit})=>[hit.chunkKey,hit.score]));
  const ranked=files&&other?mergeAssetRanks(standard,documents,this.config.milvus.rrfK):files?documents:standard;
  const required=topK;
  const buildLookup={sourceType,input,snapshot:selected};
  const prepared=await timing.measure('pg_hydrate',()=>readQueryExcerpts(ranked,unit,unit==='chunk'||Boolean(rerank),
   this.config,budget,(ids,bodyByteLimit)=>listPublishedBuilds(this.pool,scope,{...buildLookup,ids,bodyByteLimit},budget),
   read=>budget.track(this.originWork.run(read,budget.signal))));
  let matches:SearchMatch[]=prepared.map(({hit,build,row,content,images,context})=>({
   build,images,context,fileKeyword:filePoints.has(hit.chunkKey),candidate:{chunkKey:row.point_id,documentKey:build.source_id,parentId:build.source_id,content,chunkIndex:row.ordinal,chunkCount:build.chunk_count,
    denseScore:mode==='dense'?hit.score:0,keywordScore:mode==='keyword'?hit.score:filePoints.get(hit.chunkKey)??0,rrfScore:mode==='hybrid'?hit.score:0,
    metadata:{buildId:build.id,sourceRevision:build.source_revision,contentAssetRevisionId:build.content_asset_revision_id,sourceStart:row.source_start,sourceEnd:row.source_end,part:isAsset?'raw':null}},
  }));
  let needsAccessCheck=false;
  const modelMatches=matches.filter(match=>!match.fileKeyword);
  if(rerank&&modelMatches.length){
   needsAccessCheck=true;
   const adapter:RerankAdapter={rerank:(text,candidates,options)=>this.rerankWork.run(()=>rerank.rerank(text,candidates,options),options?.signal)};
   const result=await timing.measure('rerank',()=>rerankWithinBudget(adapter,query,modelMatches.map(match=>match.candidate),
    Math.min(budget.remainingMs(),this.config.rag.contentAssetRerankBudgetMs),budget));
   if(result.fallback)timing.fallback=result.fallback;
   const byPoint=new Map(modelMatches.map(match=>[match.candidate.chunkKey,match]));
   const reordered=result.candidates.map(candidate=>({...byPoint.get(candidate.chunkKey)!,candidate}));
   let position=0;
   matches=matches.map(match=>match.fileKeyword?match:reordered[position++]!);
  }
  let links:ReadonlyMap<string,RagImageLink>|undefined;
  const resolveImages=this.dependencies.resolveImages;
  if(unit==='chunk'&&input.assetMode==='links'&&resolveImages){
   const {requests}=imageReferences(matches.slice(0,required),budget);
   if(requests.size){
    const previewMs=Math.min(250,budget.remainingMs());
    if(previewMs>0){
     const signal=AbortSignal.any([budget.signal,AbortSignal.timeout(previewMs)]),deadline=performance.now()+previewMs;
     const preview:RagImageBudget={signal,remainingMs:()=>Math.min(budget.remainingMs(),Math.max(0,Math.ceil(deadline-performance.now()))),
      remainingOriginBytes:()=>budget.remainingOriginBytes(),spendOrigin:bytes=>budget.spendOrigin(bytes)};
     try{
      const work=this.previewWork.run(()=>this.originWork.run(()=>resolveImages(scope,[...requests.values()],preview),signal),signal);
      links=await timing.measure('images',()=>waitForAbort(budget.track(work),signal));
     }catch{budget.imageLimited=true;budget.check();}
     needsAccessCheck=true;
    }else budget.imageLimited=true;
   }
  }
  // Revalidate access after external work while keeping the selected article snapshot.
  if(needsAccessCheck){
   if(isAsset)await timing.measure('auth',()=>transaction(this.pool,tx=>assertScope(tx,scope),budget));
   else{
    const workspaces=[...new Set(matches.flatMap(({build})=>build.workspace_id?[build.workspace_id]:[]))];
    const allowed=new Set(await timing.measure('auth',()=>listDocumentWorkspaceIds(this.pool,scope,budget,workspaces)));
    matches=matches.filter(({build})=>build.workspace_id&&allowed.has(build.workspace_id));
   }
  }
  if(!matches.length&&budget.originLimited)throw unavailable();
  return {mode,query,matches:matches.slice(0,required),links};
 }
 private async recallFileAssets(scope:Scope,timing:SearchQueryTiming,budget:RagRequestBudget,unit:SearchUnit,
  input:RagQueryInput,query:string,topK:number):Promise<RankedCandidate[]>{
  const index=fileDocumentStore(this.config);
  let after:string|null=null,ranked:RankedCandidate[]=[];
  for(;;){
   budget.check();
   const ids=await timing.measure('pg_scope',()=>listFileAssetDocumentPage(this.pool,scope,input,after,budget));
   if(!ids.length)break;
   const hits=await timing.measure('index_search',()=>budget.track(unit==='asset'
    ? index.searchDistinct(scope.userId,ids,query,topK,budget.signal)
    : index.search(scope.userId,ids,query,topK,budget.signal)));
   const allowed=await timing.measure('pg_hydrate',()=>hydrateFileAssetDocuments(this.pool,scope,input,
    [...new Set(hits.map(hit=>hit.documentId))],budget));
   const byDocument=new Map<string,typeof allowed>();
   for(const row of allowed){
    const prior=byDocument.get(row.document_id);
    if(prior)prior.push(row);else byDocument.set(row.document_id,[row]);
   }
   const page=hits.flatMap(hit=>(byDocument.get(hit.documentId)??[]).flatMap(asset=>{
    if(hit.end>asset.source_length||hit.ordinal>=asset.chunk_count)return [];
    // Several distinct assets can reference the same immutable document. Their
    // public identities remain distinct even though the actual point is shared.
    const id=digest(JSON.stringify([asset.source_id,hit.id]));
    const row={point_id:id,ordinal:hit.ordinal,source_start:hit.start,source_end:hit.end,content_hash:hit.contentHash};
    const build:KbPublishedBuild={id:asset.document_id,source_type:'content_asset',source_id:asset.source_id,
     source_revision:asset.source_revision,content_asset_revision_id:asset.content_asset_revision_id,
     content_hash:asset.content_hash,chunk_count:asset.chunk_count,plain_index_text:true,
     asset_title:asset.asset_title,asset_updated_at:asset.asset_updated_at,asset_stale_source:false,asset_cursor:asset.asset_cursor,chunk:row};
    return [{hit:{chunkKey:id,score:hit.score,content:hit.content},row,build}];
   }));
   ranked=[...ranked,...page].sort((a,b)=>b.hit.score-a.hit.score||a.hit.chunkKey.localeCompare(b.hit.chunkKey));
   if(unit==='asset'){
    const seen=new Set<string>();
    ranked=ranked.filter(candidate=>{if(seen.has(candidate.build.source_id))return false;seen.add(candidate.build.source_id);return true;});
   }
   ranked=ranked.slice(0,topK);
   timing.recallRounds++;
   after=ids.at(-1)!;
  }
  return ranked;
 }

 private async recallTarget(scope:Scope,timing:SearchQueryTiming,budget:RagRequestBudget,unit:SearchUnit,request:{
  sourceType:'content_asset'|'file';input:RagQueryInput;selected:KbSnapshot;mode:RagQueryMode;sourceIds?:string[];
  rerank?:RerankAdapter;recallScope:RecallScope;topK:number;query:string;time?:RecallFilter['time'];
 }):Promise<RankedCandidate[]>{
  const {input,sourceType,selected,mode,sourceIds,rerank,recallScope,topK,query}=request;
  const isAsset=sourceType==='content_asset',filters=input.filters;
  const splitAssets=isAsset&&Boolean(this.config.manticore);
  const buildLookup={sourceType,input,snapshot:selected};
  // A complete ID filter bounds the number of distinct assets we can return,
  // even when one of the selected assets fills every chunk window.
  const availableAssets=unit==='asset'?sourceIds?.length:undefined;
  const required=Math.min(topK,availableAssets??topK);
  // Mutable updated_at can lag in Milvus after an edit. PG is authoritative for
  // that range, even when a large eligible set requires account-wide recall.
  const filter:RecallFilter=sourceIds?{sourceIds,...(splitAssets?{assetKinds:filters?.assetKinds}:{})}:{
   ...(input.documentKey?{sourceIds:[input.documentKey]}:{}),
   ...(isAsset?{
    ...(filters?.assetKinds?.length?{assetKinds:filters.assetKinds}:{}),
    ...(request.time?{time:request.time}:{}),
   }:{sourceTypes:documentSourceTypes}),
  };
  budget.check();
  const lease=this.acquireIndex(selected),index=lease.index;
  budget.afterWork(lease.release);
  const reserve=selected.indexLayout==='sparse-v1'&&!rerank?Math.min(required,10):0;
  const tuning=this.config.milvus;
  const denseSize=Math.max(required+reserve,tuning.denseCandidates),keywordSize=Math.max(required+reserve,tuning.bm25Candidates);
  const windows=new RecallWindows(mode==='hybrid'?[{kind:'dense',size:denseSize},{kind:'keyword',size:keywordSize}]
   :[{kind:mode,size:mode==='dense'?denseSize:keywordSize}]);
  const runIndex=<T>(operation:()=>Promise<T>)=>budget.track(operation());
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
  const buildsByPoint=new Map<string,KbPublishedBuild>();
  const seenPoints=new Set<string>();
  const wanted=rerank?Math.max(required,mode==='hybrid'?tuning.hybridCandidates:denseSize):required;
  let ranked:RankedCandidate[]=[], counted=0;
  for(;;){
   budget.check();
   const stop=await windows.advance(recall);
   timing.recallRounds=Math.max(timing.recallRounds,windows.rounds);
   timing.recallCandidates+=windows.requestedCandidates-counted;
   counted=windows.requestedCandidates;
   if(stop){timing.recallStop=stop;break;}
   const freshPoints=new Set(windows.hits().flat().filter(hit=>Number.isFinite(hit.score)&&!seenPoints.has(hit.chunkKey)).map(hit=>hit.chunkKey));
   if(freshPoints.size){
    const rows=await timing.measure('pg_hydrate',()=>listPublishedBuilds(this.pool,scope,{
     ...buildLookup,pointIds:[...freshPoints],...(unit==='asset'?{assetView:true as const}:{})},budget));
    for(const id of freshPoints)seenPoints.add(id);
    for(const build of rows)if(build.chunk)buildsByPoint.set(build.chunk.point_id,build);
   }
   const branches=windows.hits().map(hits=>hits.filter(hit=>{
    const build=buildsByPoint.get(hit.chunkKey);
    if(!build?.chunk||!Number.isFinite(hit.score))return false;
    if(hit.content===undefined)return !requiresIndexedText;
    // Check the indexed text only when it is used as the returned excerpt.
    return !build.plain_index_text||digest(hit.content)===build.chunk.content_hash;
   }));
   const ordered=mode==='hybrid'?fuseRankedRecall(branches,branches.reduce((total,hits)=>total+hits.length,0),tuning.rrfK)
    :branches[0]!.sort((a,b)=>b.score-a.score||a.chunkKey.localeCompare(b.chunkKey));
   const unique=new Set<string>();
   ranked=[];
   let duplicateAssets=false;
   for(const hit of ordered){
    const build=buildsByPoint.get(hit.chunkKey)!;
    const key=unit==='asset'?build.source_id:hit.chunkKey;
    if(unique.has(key)){if(unit==='asset')duplicateAssets=true;continue;}
    unique.add(key);
    ranked.push({hit,build,row:build.chunk!});
    if(ranked.length===wanted)break;
   }
   if(ranked.length>=required){timing.recallStop='satisfied';break;}
   // An asset list counts distinct articles. Only duplicate articles warrant a wider index window.
   if(!duplicateAssets){timing.recallStop=windows.hasFullWindow()?'window':'exhausted';break;}
  }
  return ranked;
 }
}
