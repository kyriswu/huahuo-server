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
export type RagQueryMode='keyword'|'dense'|'hybrid';
export interface RagQueryInput extends KbBuildFilters {query:string;mode?:RagQueryMode;sourceType?:'content_asset'|'file';topK?:number;assetMode?:'ids'|'links';}
export interface RagImageRequest{sourceType:KbSourceType;sourceId:string;workspaceId?:string;sourceRevision:string;resourceId:string;}
export interface RagImageLink{url:string;expiresAt:string;}
export const ragImageKey=(image:RagImageRequest)=>JSON.stringify([image.sourceType,image.sourceId,image.workspaceId,image.sourceRevision,image.resourceId]);
export interface RagQueryDependencies{embedding?:EmbeddingClient;index?:IndexFactory;rerank?:RerankAdapter;resolveImages?:(scope:Scope,images:RagImageRequest[])=>Promise<ReadonlyMap<string,RagImageLink>>;}
const maxRecallCandidates = 1000;
export class RagQueryService {
 private indexes=new Map<string,{target:string;index:HybridIndex|KeywordIndex;active:number;revision:number;retired:boolean}>();
 constructor(private readonly pool:pg.Pool,private readonly config:AppConfig,private readonly dependencies:RagQueryDependencies={}){}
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
 async close(){await Promise.all([...this.indexes.values()].map(entry=>entry.index.close()));this.indexes.clear();}
 async query(scope:Scope,input:RagQueryInput,timing=new SearchQueryTiming()):Promise<{mode:RagQueryMode;query:string;results:Array<Record<string,unknown>>}>{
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
   await transaction(this.pool,tx=>assertScope(tx,scope));
   if (!indexConfigured) {
    if(!this.config.kb.contentAssetEnabled)return {mode,query,results:[]};
    throw new DomainError(503,'RAG_SEARCH_UNAVAILABLE');
   }
   recallScope = { userId: scope.userId, accountWide: true };
  } else {
   const workspaceIds = await timing.measure('pg_scope', () => listDocumentWorkspaceIds(this.pool, scope));
   if (!workspaceIds.length || (input.documentKey !== undefined && !input.documentKey.trim())) return { mode, query, results: [] };
   if (!indexConfigured) {
    const hasDocuments = await timing.measure('pg_scope', () => hasPublishedDocuments(this.pool, scope, input.documentKey));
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
  const lease=this.acquireIndex(selected),index=lease.index;
  const rerank=isContentAsset&&mode!=='keyword'?this.reranker():undefined;
  const reserve=selected.indexLayout==='sparse-v1'&&!rerank?Math.min(topK,10):0;
  const limit=Math.max(topK+reserve,mode==='keyword'?this.config.milvus.bm25Candidates:mode==='dense'?this.config.milvus.denseCandidates:this.config.milvus.hybridCandidates);
  const denseLimit=Math.max(topK+reserve,this.config.milvus.denseCandidates),keywordLimit=Math.max(topK+reserve,this.config.milvus.bm25Candidates);
  type Candidate = { hit: RecallHit; row: KbPublishedChunk; build: KbPublishedBuild };
  try{
   await timing.measure('index_ready',()=>index.ensureReady());
   const embedQuery=async()=>{
    const tokenizer=await kbTokenizer(selected);if(await tokenizer.count(query)>tokenizer.maxInputTokens)throw new DomainError(400,'RAG_QUERY_TOO_LONG');
    const embedder=this.dependencies.embedding??kbEmbedding(this.config,selected);
    const vector=(await timing.measure('embedding',()=>embedder.embed([query],{textType:'query',onAttempt:a=>timing.embeddingAttempts.push(a)})))[0];
    if(!vector||vector.length!==1024)throw new DomainError(503,'KB_EMBEDDING_DIMENSION');
    return vector;
   };
   const prepareKeyword=mode!=='dense'?index.prepareKeywordSearch:undefined;
   const [embedding,keyword]=await Promise.allSettled([
    mode==='keyword'?undefined:embedQuery(),
    prepareKeyword?timing.measure('index_search',()=>index.prepareKeywordSearch!(query))
     :(options:Parameters<KeywordIndex['searchKeyword']>[1])=>index.searchKeyword(query,options),
   ]);
   if(embedding.status==='rejected')throw embedding.reason;
   if(keyword.status==='rejected')throw keyword.reason;
   const vector=embedding.value,searchKeyword=keyword.value;
   const recall = (kind: 'keyword' | 'dense', budget: number) => timing.measure('index_search', () => {
    const options: SearchOptions = { scope: recallScope, filter, limit: budget };
    return kind === 'keyword' ? searchKeyword(options) : requireIndexKind(index,'hybrid').search(vector!,options);
   });
   const requiresIndexedText = !isContentAsset && selected.indexLayout !== 'sparse-v1';
   let shortlist: Candidate[] = [];
   let budget = limit, denseBudget = denseLimit, keywordBudget = keywordLimit;
   while (true) {
    const branches = mode === 'hybrid' ? [['dense', denseBudget], ['keyword', keywordBudget]] as const : [[mode, budget]] as const;
    const recalls = await Promise.all(branches.map(([kind, size]) => recall(kind, size)));
    const pointIds = [...new Set(recalls.flatMap(hits => hits.filter(hit => Number.isFinite(hit.score)).map(hit => hit.chunkKey)))];
    if (!pointIds.length) break;
    const matches = await timing.measure('pg_hydrate', () => listPublishedBuilds(this.pool, scope, { ...buildLookup, pointIds }));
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
    budget = Math.min(budget * 2, maxRecallCandidates);
    denseBudget = Math.min(denseBudget * 2, maxRecallCandidates);
    keywordBudget = Math.min(keywordBudget * 2, maxRecallCandidates);
   }
   // Source lookup, not a duplicate chunk-text column, is the authority.
   const loaded=new Map<string,string|null>();
   const hydrate=async(batch:Candidate[])=>timing.measure('pg_hydrate',async()=>{
    const missing=[...new Set(batch.map(({build})=>build.id).filter(id=>!loaded.has(id)))];
    if(missing.length){
     const bodies=new Map((await listPublishedBuilds(this.pool,scope,{...buildLookup,ids:missing,includeBody:true})).map(build=>[build.id,build]));
     for(const id of missing){
      const body=bodies.get(id);
      let source:string|null=null;
      if(body&&(body.source_body!=null||body.source_uri)){
       try{source=await readSourceBody(this.config,body.content_hash,{content:body.source_body,uri:body.source_uri});}
       catch(error){
        const reason=error as {message?:string;code?:string;name?:string};
        if(reason?.message!=='KB_BODY_CHANGED'&&reason?.code!=='ENOENT'&&reason?.name!=='NoSuchKey')throw error;
       }
      }
      loaded.set(id,source);
     }
    }
    const hydrated:RagSearchCandidate[]=[];
    for(const {hit:h,row,build:b} of batch){
     const source=loaded.get(b.id);
     if(source==null||row.source_start<0||row.source_end>source.length||row.source_start>=row.source_end)continue;
     const content=source.slice(row.source_start,row.source_end);
     if(digest(content)!==row.content_hash||(h.content!==undefined&&content!==h.content))continue;
     hydrated.push({chunkKey:row.point_id,documentKey:b.source_id,parentId:b.source_id,content,chunkIndex:row.ordinal,chunkCount:b.chunk_count,denseScore:mode==='dense'?h.score:0,keywordScore:mode==='keyword'?h.score:0,rrfScore:mode==='hybrid'?h.score:0,metadata:{buildId:b.id,sourceRevision:b.source_revision,contentAssetRevisionId:b.content_asset_revision_id,sourceStart:row.source_start,sourceEnd:row.source_end,part:isContentAsset?'raw':null}});
    }
    return hydrated;
   });
   let ranked:RagSearchCandidate[]=[];
   let current=new Map<string,KbPublishedBuild>();
   const recheck=async()=>{
    const buildIds=[...new Set(ranked.map(c=>String(c.metadata!.buildId)))];
    current=new Map((buildIds.length?await timing.measure('pg_recheck',()=>listPublishedBuilds(this.pool,scope,{...buildLookup,ids:buildIds})):[]).map(b=>[b.id,b]));
    ranked=ranked.filter(c=>current.get(String(c.metadata!.buildId))?.source_revision===c.metadata!.sourceRevision);
   };
   if(rerank&&shortlist.length){
    ranked=await hydrate(shortlist);
    if(ranked.length){
     const result=await timing.measure('rerank',()=>rerankWithinBudget(rerank,query,ranked,this.config.rag.contentAssetRerankBudgetMs));
     ranked=result.candidates;
     if(result.fallback)timing.fallback=result.fallback;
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
   const parsed=new Map<string,KbImage[]>(),requests=new Map<string,RagImageRequest>();
   const selectedChunks=ranked.slice(0,topK).map(c=>{
    const build=current.get(String(c.metadata!.buildId))!;
    let all=parsed.get(build.id);
    if(!all){all=kbImages(loaded.get(build.id)!);parsed.set(build.id,all);}
    const start=Number(c.metadata!.sourceStart),end=Number(c.metadata!.sourceEnd);
    const images=all.filter(image=>image.nodeStart<end&&image.nodeEnd>start).map(image=>{
     const request={sourceType:build.source_type,sourceId:build.source_id,...(build.workspace_id?{workspaceId:build.workspace_id}:{}),sourceRevision:build.source_revision,resourceId:image.resourceId};
     requests.set(ragImageKey(request),request);return {image,request};
    });
    return {c,build,start,end,images};
   });
   const links=input.assetMode==='links'&&requests.size&&this.dependencies.resolveImages?await this.dependencies.resolveImages(scope,[...requests.values()]):new Map<string,RagImageLink>();
   const results=selectedChunks.map(({c,build,start,end,images})=>{
    const replacements=new Map(images.flatMap(({image,request})=>{const link=links.get(ragImageKey(request));return link?[[image.resourceId,link.url] as const]:[];}));
    const localImages=images.map(({image})=>image).filter(image=>image.nodeStart>=start&&image.nodeEnd<=end).map(image=>({...image,nodeStart:image.nodeStart-start,nodeEnd:image.nodeEnd-start,contentStart:image.contentStart-start,contentEnd:image.contentEnd-start}));
    return {...c,chunkId:c.chunkKey,sourceType:build.source_type,sourceRevision:c.metadata!.sourceRevision,sourceStart:start,sourceEnd:end,part:isContentAsset?'raw':null,revisionId:isContentAsset?build.content_asset_revision_id:c.metadata!.sourceRevision,...(isContentAsset?{partRevisionId:c.metadata!.sourceRevision}:{}),
     images:images.map(({image,request})=>({resourceId:request.resourceId,alt:image.alt,sourceStart:image.nodeStart,sourceEnd:image.nodeEnd,...links.get(ragImageKey(request))})),
     ...(input.assetMode==='links'?{displayMarkdown:renderKbImages(c.content,localImages,replacements)}:{}),evidence:{child:c.content},context:null};
   });
   return {mode,query,results};
  }catch(e){if(e instanceof DomainError)throw e;throw new DomainError(503,'RAG_SEARCH_UNAVAILABLE',false,{cause:e});}
  finally{await lease.release();}
 }
}
