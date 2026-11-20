import type pg from 'pg';
import type {AppConfig} from '../../config/config.js';
import {DomainError,type Scope} from '../identity/store.js';
import {kbSnapshot,kbEmbedding,kbTokenizer,knowledgeIndex,type IndexFactory} from '../kb/profile.js';
import {listPublishedBuilds,listPublishedChunks,sourceContent,type KbBuildFilters,type KbChunkCursor,type KbPublishedBuild,type KbPublishedChunk} from '../kb/read.js';
import type {KbSourceType,KbSnapshot} from '../kb/types.js';
import type {HybridIndex,KeywordIndex} from '../../lib/search-index/types.js';
import {requireIndexKind} from '../../lib/search-index/factory.js';
import {digest} from '../../lib/crypto.js';
import type {EmbeddingClient} from '../../integrations/embedding.js';
import {HttpRerankAdapter,MockRerankAdapter,rerankWithinBudget,fuseRankedRecall,type RerankAdapter,type RagSearchCandidate} from './search.js';
import {NoteQueryTiming} from './query-timing.js';
import { NOTE_EMBEDDING_MODEL, NOTE_EMBEDDING_PROFILE } from '../../lib/search-index/model-profile.js';
import {kbImages,renderKbImages,type KbImage} from '../../lib/kb-images.js';
export type RagQueryMode='keyword'|'dense'|'hybrid';
export interface RagQueryInput extends KbBuildFilters{query:string;mode?:RagQueryMode;sourceType?:'note'|'file';topK?:number;assetMode?:'ids'|'links';}
export interface RagImageRequest{sourceType:KbSourceType;sourceId:string;workspaceId:string;sourceRevision:string;resourceId:string;}
export interface RagImageLink{url:string;expiresAt:string;}
export const ragImageKey=(image:RagImageRequest)=>JSON.stringify([image.sourceType,image.sourceId,image.workspaceId,image.sourceRevision,image.resourceId]);
export interface RagQueryDependencies{embedding?:EmbeddingClient;index?:IndexFactory;rerank?:RerankAdapter;resolveImages?:(scope:Scope,images:RagImageRequest[])=>Promise<ReadonlyMap<string,RagImageLink>>;}
const sourcePageSize=128;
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
  if(!entry){entry={target,index:this.dependencies.index?.(snapshot)??knowledgeIndex(this.config,snapshot),active:0,revision:this.config.runtimeRevision,retired:false};this.indexes.set(key,entry);}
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
 async query(scope:Scope,input:RagQueryInput,timing=new NoteQueryTiming()):Promise<{mode:RagQueryMode;query:string;results:Array<Record<string,unknown>>}>{
  const query=input.query?.trim();if(!query||query.length>2000)throw new DomainError(400,'RAG_QUERY_INVALID');
  if(input.assetMode&&!['ids','links'].includes(input.assetMode))throw new DomainError(400,'RAG_ASSET_MODE_INVALID');
  const sourceType=input.sourceType??'note';if(!['note','file'].includes(sourceType))throw new DomainError(400,'RAG_SOURCE_TYPE_INVALID');
  const note=sourceType==='note';const mode=note?input.mode??'hybrid':'keyword';
  if(note&&!['dense','keyword','hybrid'].includes(mode))throw new DomainError(400,'RAG_QUERY_MODE_INVALID');
  const topK=Math.min(50,Math.max(1,input.topK??10));
  const buildLookup={sourceType,input,limit:sourcePageSize};
  let builds=await timing.measure('pg_scope',()=>listPublishedBuilds(this.pool,scope,buildLookup));
  if(!builds.length)return {mode,query,results:[]};
  const selected=kbSnapshot(this.config,note?'note-hybrid':'document-keyword','markdown');
  const validateBuilds=(page:KbPublishedBuild[])=>{
   if(page.some(b=>b.snapshot.target.connectionId!==selected.target.connectionId||b.snapshot.target.database!==selected.target.database||b.snapshot.target.collection!==selected.target.collection))throw new DomainError(503,'KB_TARGET_CHANGED');
    if(note&&page.some(b=>b.snapshot.embedding?.model!==NOTE_EMBEDDING_MODEL||b.snapshot.embedding.dimensions!==1024||b.snapshot.embedding.profile!==NOTE_EMBEDDING_PROFILE))throw new DomainError(503,'KB_PROFILE_CHANGED');
  };
  validateBuilds(builds);
  const lease=this.acquireIndex(selected),index=lease.index;
  const limit=Math.max(topK,mode==='keyword'?this.config.milvus.bm25Candidates:mode==='dense'?this.config.milvus.denseCandidates:this.config.milvus.hybridCandidates);
  const denseLimit=Math.max(topK,this.config.milvus.denseCandidates),keywordLimit=Math.max(topK,this.config.milvus.bm25Candidates);
  const pointPageSize=Math.max(256,limit,denseLimit,keywordLimit);
  type Hit=Awaited<ReturnType<KeywordIndex['searchKeyword']>>[number];
  type Candidate={hit:Hit;row:KbPublishedChunk;build:KbPublishedBuild};
  const best=new Map<string,Candidate>(),denseBest=new Map<string,Candidate>(),keywordBest=new Map<string,Candidate>();
  try{
   await timing.measure('index_ready',()=>index.ensureReady());
   let vector:number[]|undefined;
   if(mode!=='keyword'){
    const tokenizer=await kbTokenizer(selected);if(await tokenizer.count(query)>tokenizer.maxInputTokens)throw new DomainError(400,'RAG_QUERY_TOO_LONG');
    const embedder=this.dependencies.embedding??kbEmbedding(this.config,selected);
    vector=(await timing.measure('embedding',()=>embedder.embed([query],{textType:'query',onAttempt:a=>timing.embeddingAttempts.push(a)})))[0];
    if(!vector||vector.length!==1024)throw new DomainError(503,'KB_EMBEDDING_DIMENSION');
   }
   // Every source and current published point is visited with bounded SQL/recall
   // pages. Never search unversioned source IDs: stale/unpublished points can
   // otherwise consume the candidate budget before the authoritative recheck.
   while(builds.length){
    validateBuilds(builds);
    const byBuild=new Map(builds.map(b=>[b.id,b]));
    const chunkLookup={mode:selected.mode,buildIds:builds.map(b=>b.id),limit:pointPageSize};
    let cursor:KbChunkCursor|undefined;
    while(true){
     const rows=await timing.measure('pg_scope',()=>listPublishedChunks(this.pool,scope,{...chunkLookup,cursor}));
     if(!rows.length)break;
     const byPoint=new Map(rows.map(row=>[row.point_id,row])),byWorkspace=new Map<string,KbPublishedChunk[]>();
     for(const row of rows){const workspaceId=byBuild.get(row.build_id)!.workspace_id;const group=byWorkspace.get(workspaceId)??[];group.push(row);byWorkspace.set(workspaceId,group);}
     for(const [workspaceId,group]of byWorkspace){
      const recallScope={userId:scope.userId,workspaceId,pointIds:group.map(row=>row.point_id)};
      const allowed=new Set(recallScope.pointIds);
      const collect=async(target:Map<string,Candidate>,budget:number,kind:'dense'|'keyword')=>{
       const options={scope:recallScope,limit:budget};
       const hits=await timing.measure('index_search',()=>kind==='keyword'?index.searchKeyword(query,options):requireIndexKind(index,'hybrid').search(vector!,options));
       for(const hit of hits){const row=byPoint.get(hit.chunkKey);if(!row||!allowed.has(hit.chunkKey)||!Number.isFinite(hit.score)||digest(hit.content)!==row.content_hash)continue;
        const previous=target.get(hit.chunkKey);if(!previous||previous.hit.score<hit.score)target.set(hit.chunkKey,{hit,row,build:byBuild.get(row.build_id)!});
       }
       const ranked=[...target.values()].sort((a,b)=>b.hit.score-a.hit.score||a.hit.chunkKey.localeCompare(b.hit.chunkKey));
       for(const discarded of ranked.slice(budget))target.delete(discarded.hit.chunkKey);
      };
      if(mode==='hybrid'){
       await collect(denseBest,denseLimit,'dense');await collect(keywordBest,keywordLimit,'keyword');
      }else await collect(best,limit,mode==='dense'?'dense':'keyword');
     }
     if(rows.length<pointPageSize)break;
     const last=rows.at(-1)!;cursor={buildId:last.build_id,ordinal:last.ordinal};
    }
    if(builds.length<sourcePageSize)break;
    const last=builds.at(-1)!;
    const next={createdAt:last.cursor_created_at,id:last.id};
    builds=await timing.measure('pg_scope',()=>listPublishedBuilds(this.pool,scope,{...buildLookup,cursor:next}));
   }
   if(mode==='hybrid'){
    const fused=fuseRankedRecall([[...denseBest.values()].map(c=>c.hit),[...keywordBest.values()].map(c=>c.hit)],limit,this.config.milvus.rrfK);
    for(const hit of fused){const candidate=denseBest.get(hit.chunkKey)??keywordBest.get(hit.chunkKey)!;best.set(hit.chunkKey,{...candidate,hit});}
   }
   // Source lookup, not a duplicate chunk-text column, is the authority.
   const loaded=new Map<string,Awaited<ReturnType<typeof sourceContent>>>();
   const candidates:RagSearchCandidate[]=[];
   await timing.measure('pg_hydrate',async()=>{
    for(const {hit:h,row,build:b} of [...best.values()].sort((a,b)=>b.hit.score-a.hit.score||a.hit.chunkKey.localeCompare(b.hit.chunkKey))){
     try{let source=loaded.get(b.id);if(!source){source=await sourceContent(this.pool,this.config,b);loaded.set(b.id,source);}
      const content=source.content.slice(row.source_start,row.source_end);if(digest(content)!==row.content_hash||content!==h.content)continue;
      candidates.push({chunkKey:row.point_id,documentKey:b.source_id,parentId:b.source_id,content,chunkIndex:row.ordinal,chunkCount:b.chunk_count,denseScore:mode==='dense'?h.score:0,keywordScore:mode==='keyword'?h.score:0,rrfScore:mode==='hybrid'?h.score:0,metadata:{buildId:b.id,sourceRevision:b.source_revision,noteRevisionId:b.note_revision_id,sourceStart:row.source_start,sourceEnd:row.source_end,part:note?'raw':null}});
     }catch(e){if(!(e instanceof DomainError))throw e;}
    }
   });
   let ranked=candidates;
   const rerank=note&&mode!=='keyword'?this.reranker():undefined;
   if(rerank&&candidates.length){const result=await timing.measure('rerank',()=>rerankWithinBudget(rerank,query,candidates,this.config.rag.noteRerankBudgetMs));ranked=result.candidates;if(result.fallback)timing.fallback=result.fallback;}
   const buildIds=[...new Set(candidates.map(c=>String(c.metadata!.buildId)))];
   const current=new Map((buildIds.length?await timing.measure('pg_recheck',()=>listPublishedBuilds(this.pool,scope,{...buildLookup,buildIds})):[]).map(b=>[b.id,b]));
   // Only final, rechecked topK chunks can request images. UUIDs stay in the
   // evidence; expiring URLs are a separate view, never rerank input or offsets.
   const parsed=new Map<string,KbImage[]>(),requests=new Map<string,RagImageRequest>();
   const selectedChunks=ranked.filter(c=>current.has(String(c.metadata!.buildId))).slice(0,topK).map(c=>{
    const build=current.get(String(c.metadata!.buildId))!;
    let all=parsed.get(build.id);
    if(!all){all=kbImages(loaded.get(build.id)!.content);parsed.set(build.id,all);}
    const start=Number(c.metadata!.sourceStart),end=Number(c.metadata!.sourceEnd);
    const images=all.filter(image=>image.nodeStart<end&&image.nodeEnd>start).map(image=>{
     const request={sourceType:build.source_type,sourceId:build.source_id,workspaceId:build.workspace_id,sourceRevision:build.source_revision,resourceId:image.resourceId};
     requests.set(ragImageKey(request),request);return {image,request};
    });
    return {c,build,start,end,images};
   });
   const links=input.assetMode==='links'&&requests.size&&this.dependencies.resolveImages?await this.dependencies.resolveImages(scope,[...requests.values()]):new Map<string,RagImageLink>();
   const results=selectedChunks.map(({c,build,start,end,images})=>{
    const replacements=new Map(images.flatMap(({image,request})=>{const link=links.get(ragImageKey(request));return link?[[image.resourceId,link.url] as const]:[];}));
    const localImages=images.map(({image})=>image).filter(image=>image.nodeStart>=start&&image.nodeEnd<=end).map(image=>({...image,nodeStart:image.nodeStart-start,nodeEnd:image.nodeEnd-start,contentStart:image.contentStart-start,contentEnd:image.contentEnd-start}));
    return {...c,chunkId:c.chunkKey,sourceType:build.source_type,sourceRevision:c.metadata!.sourceRevision,sourceStart:start,sourceEnd:end,part:note?'raw':null,revisionId:note?build.note_revision_id:c.metadata!.sourceRevision,...(note?{partRevisionId:c.metadata!.sourceRevision}:{}),
     images:images.map(({image,request})=>({resourceId:request.resourceId,alt:image.alt,sourceStart:image.nodeStart,sourceEnd:image.nodeEnd,...links.get(ragImageKey(request))})),
     ...(input.assetMode==='links'?{displayMarkdown:renderKbImages(c.content,localImages,replacements)}:{}),evidence:{child:c.content},context:null};
   });
   return {mode,query,results};
  }catch(e){if(e instanceof DomainError)throw e;throw new DomainError(503,'RAG_SEARCH_UNAVAILABLE',false,{cause:e});}
  finally{await lease.release();}
 }
}
