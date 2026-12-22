import {digest} from '../../lib/crypto.js';
import type pg from 'pg';
import type { AppConfig } from '../../config/config.js';
import type { Attempt } from '../tasks/execution.js';
import { DomainError,transaction } from '../identity/store.js';
import type { EmbeddingAdapter } from '../../lib/rag-indexing/index.js';
import { writeKnowledgePoints } from './write-points.js';
import { requireIndexKind } from '../../lib/search-index/factory.js';
import { SearchIndexError, type HybridIndex, type KeywordIndex } from '../../lib/search-index/types.js';
import { milvusOperationGate } from '../../integrations/search-index/milvus.js';
import { createMilvusInspection } from '../../integrations/search-index/milvus-inspection.js';
import { splitKnowledgeContent } from './split.js';
import { CHUNK_RULE_VERSION } from '../../lib/document-processing/source-spans.js';
import { kbTokenizer,kbEmbedding,knowledgeIndex,type IndexFactory } from './profile.js';
import { createBuild,persistedPlanState,sameIndexTarget,sourceContent,sourceState } from './repository.js';
import { identifyChunks,matchesStoredChunk,type StoredChunk } from './plan.js';
import { tablesForSource,type KbBuild,type KbSource,type KbSnapshot,type KbSourceType } from './types.js';
import type { TokenCounter } from '../../lib/document-processing/types.js';
import { logAssetIndexPlan, tracedOperation } from '../../observability/telemetry.js';
import { lockOwnedAttemptTx } from '../tasks/lifecycle.js';
import {withKbSourceLock,type KbSourceLock} from './source-lock.js';
import {assetPointMetadataFields,auditMaxPageSize,auditPrimary,mismatchedPointFields,type PointInspection} from './consistency.js';
export class KbJobError extends Error{constructor(readonly code:string,readonly retryable=true){super(code);}}
type PointReader=Pick<PointInspection,'lookup'>&{close():Promise<void>};
export interface KbDependencies {index?:IndexFactory;embedding?:(snapshot:KbSnapshot)=>EmbeddingAdapter;tokenizer?:(snapshot:KbSnapshot)=>Promise<TokenCounter>; inspect?:(snapshot:KbSnapshot)=>PointReader;}
const chunkWriteBatchSize=256;
export class KnowledgeIndexJobs {
 constructor(readonly pool:pg.Pool,readonly config:AppConfig,readonly dependencies:KbDependencies={}){}
 async close():Promise<void>{}
 private index(snapshot:KbSnapshot):HybridIndex|KeywordIndex{return this.dependencies.index?.(snapshot)??knowledgeIndex(this.config,snapshot,undefined,this.pool);}
 private inspect(snapshot:KbSnapshot):PointReader|undefined{
  return this.dependencies.inspect?.(snapshot)??(!this.dependencies.index&&this.config.milvus.address?createMilvusInspection(this.config.milvus,snapshot,milvusOperationGate(this.config)):undefined);
 }
 private async restoreAcknowledged(build:KbBuild,source:KbSource,index:HybridIndex|KeywordIndex,pending:ReturnType<typeof identifyChunks>,signal:AbortSignal){
  const inspection=pending.length?this.inspect(build.snapshot):undefined;
  const recovered=new Set<string>();
  if(!inspection)return recovered;
  const primary=auditPrimary(build.snapshot);
  try{
   await tracedOperation('rag.index.resume_readback',{'rag.source_type':source.type},async()=>{
    await index.ensureReady();
    for(let offset=0;offset<pending.length;offset+=auditMaxPageSize){
     signal.throwIfAborted();
     const batch=pending.slice(offset,offset+auditMaxPageSize);
     const observed=new Map((await inspection.lookup(batch.map(point=>point.pointId))).map(row=>[String(row[primary]),row]));
     for(const {pointId,draft} of batch){
      const row=observed.get(pointId);
      if(!row)continue;
      const asset=source.assetMetadata;
      const mismatches=mismatchedPointFields(build.snapshot,{
       build_id:build.id,point_id:pointId,ordinal:draft.ordinal,user_id:source.userId,source_id:source.id,
       source_type:source.type,workspace_id:source.workspaceId,content_hash:draft.contentHash,
       source_start:draft.start,source_end:draft.end,index_status:'ready',
       ...(asset?{asset_kind:asset.assetKind,created_at:new Date(asset.createdAt),updated_at:new Date(asset.updatedAt)}:{}),
      },row);
      // A resumed asset build refreshes these scalar fields before publication.
      if(mismatches.every(field=>build.snapshot.assetMetadata&&assetPointMetadataFields.has(field)))recovered.add(pointId);
     }
    }
   });
  }catch(error){
   signal.throwIfAborted();
   if(error instanceof SearchIndexError&&!error.retryable)throw error;
   // Unverified points keep their stable IDs and go through the normal bounded writer.
  }finally{await inspection.close().catch(()=>undefined);}
  return recovered;
 }
 private async ownsLease(tx:pg.Client,attempt:Attempt){
  const task=await lockOwnedAttemptTx(tx,attempt);
  return !!task?.user_id && task.user_id===attempt.task.user_id && task.workspace_id===attempt.task.workspace_id;
 }
 private async lease(tx:pg.Client,attempt:Attempt){
  if(!await this.ownsLease(tx,attempt))throw new KbJobError('KB_LEASE_LOST');
 }
 async indexSource(source:KbSource,attempt:Attempt,snapshot:KbSnapshot):Promise<{digest:string;bytes:number}>{
  return withKbSourceLock(this.pool,source.type,source.id,attempt.signal,async lock=>{
   const build=await lock.transaction(async tx=>{
    await this.lease(tx,attempt);
    const s=await sourceState(tx,{source_type:source.type,source_id:source.id,user_id:source.userId,...(source.workspaceId?{workspace_id:source.workspaceId}:{})},true,'status');
    if(s.deleted||s.revision!==source.revision)throw new KbJobError('KB_SOURCE_SUPERSEDED',false);
    const built=await createBuild(tx,source,attempt.task.id,snapshot);
    await this.lease(tx,attempt);
    return built;
   });
   return this.executeLockedBuild(build,attempt,lock);
  });
 }
 async refreshContentAssetMetadata(id:string,attempt:Attempt){
  const type='content_asset',userId=attempt.task.user_id!,{builds}=tablesForSource(type);
  return withKbSourceLock(this.pool,type,id,attempt.signal,async lock=>{
   const current=await lock.transaction(async tx=>{
    await this.lease(tx,attempt);
    const state=await sourceState(tx,{source_type:type,source_id:id,user_id:userId},true,'status');
    await this.lease(tx,attempt);
    if(state.deleted||!state.assetMetadata)return;
    const build=(await tx.query<KbBuild>(`SELECT * FROM ${builds} WHERE user_id=$1 AND source_id=$2
     AND source_revision=$3 AND published AND status='ready' AND snapshot->>'assetMetadata'='true'`,[userId,id,state.revision])).rows[0];
    if(build)return {build,metadata:{...state.assetMetadata,buildId:build.id}};
   });
   if(current){
    const index=this.index(current.build.snapshot);
    try{await this.updateMetadata(requireIndexKind(index,'hybrid'),current.build.id,current.metadata,lock.signal);}
    finally{await index.close();}
   }
   return {digest:digest(id),bytes:0};
  });
 }
 private async updateMetadata(index:HybridIndex,buildId:string,metadata:NonNullable<KbSource['assetMetadata']>&{buildId:string},signal:AbortSignal){
  if(!index.updateAssetMetadata)return;
  const {chunks}=tablesForSource('content_asset');
  let ordinal=-1;
  while(true){
   signal.throwIfAborted();
   const points=(await this.pool.query<Pick<StoredChunk,'point_id'|'ordinal'>>(`SELECT point_id,ordinal FROM ${chunks}
    WHERE build_id=$1 AND ordinal>$2 AND index_status='ready' ORDER BY ordinal LIMIT $3`,[buildId,ordinal,chunkWriteBatchSize])).rows;
   if(!points.length)return;
   signal.throwIfAborted();
   await index.updateAssetMetadata(points.map(point=>point.point_id),metadata,{signal});
   if(points.length<chunkWriteBatchSize)return;
   ordinal=points.at(-1)!.ordinal;
  }
 }
 async executeBuild(id:string,attempt:Attempt,sourceType:KbSourceType){
  const {builds}=tablesForSource(sourceType);
  const document=sourceType!=='content_asset';
  const owned=`FROM ${builds} WHERE id=$1 AND user_id=$2 AND task_id=$4 AND source_type=$5 AND ${document?'workspace_id=$3':'$3::uuid IS NULL'}`;
  const values=[id,attempt.task.user_id,attempt.task.workspace_id,attempt.task.id,sourceType];
  const target=(await this.pool.query<{source_id:string}>(`SELECT source_id ${owned}`,values)).rows[0];
  if(!target)throw new KbJobError('KB_BUILD_NOT_FOUND',false);
  return withKbSourceLock(this.pool,sourceType,target.source_id,attempt.signal,async lock=>{
   // Cleanup may have invalidated the plan while this attempt waited for the lock.
   const build=(await this.pool.query<KbBuild>(`SELECT * ${owned}`,values)).rows[0];
   if(!build)throw new KbJobError('KB_BUILD_NOT_FOUND',false);
   return this.executeLockedBuild(build,attempt,lock);
  });
 }
 private async executeLockedBuild(build:KbBuild,attempt:Attempt,lock:KbSourceLock){
  const {id,source_type:sourceType}=build,{signal}=lock;
  const {builds,chunks}=tablesForSource(sourceType);
  const {mode}=build.snapshot;
   let source:KbSource;
   try{source=await sourceContent(this.pool,this.config,build,signal);}catch(e){if(e instanceof DomainError)throw new KbJobError(e.code,false);throw e;}
   // After publication, a retry can finish the task without reopening its writer.
   const index=build.published?undefined:this.index(build.snapshot);
   const check=async(tx:pg.Client)=>{
    await this.lease(tx,attempt);
    const state=await sourceState(tx,build,true,'status');
    const owner=(await tx.query(`SELECT task_id FROM ${builds} WHERE id=$1 FOR UPDATE`,[id])).rows[0];
    if(owner?.task_id!==attempt.task.id)throw new KbJobError('KB_SOURCE_SUPERSEDED',false);
    const newer=await tx.query(`SELECT 1 FROM ${builds} WHERE source_type=$1 AND source_id=$2 AND source_revision=$4 AND (created_at,id)>(SELECT created_at,id FROM ${builds} WHERE id=$3) LIMIT 1`,[build.source_type,build.source_id,id,build.source_revision]);
    if(state.deleted||state.revision!==build.source_revision||newer.rowCount)throw new KbJobError('KB_SOURCE_SUPERSEDED',false);
    await this.lease(tx,attempt);
   };
   try{
    if(index){
     if(build.snapshot.rules.version!==CHUNK_RULE_VERSION)throw new KbJobError('KB_PROFILE_CHANGED',false);
     const assetMetadata=build.snapshot.assetMetadata&&source.assetMetadata?{...source.assetMetadata,buildId:id}:undefined;
     const tokenizer=mode==='hybrid'?await(this.dependencies.tokenizer?.(build.snapshot)??kbTokenizer(build.snapshot)):undefined;
     const {chunks:drafts,structure,emptyReason:empty}=await splitKnowledgeContent(source.content,mode,{format:source.format,assetKind:source.assetMetadata?.assetKind,signal,rules:build.snapshot.rules,...(tokenizer?{tokenizer}:{})});
     // A zero-row build needs positive evidence from the source after model input normalization.
     const emptyReason=sourceType==='content_asset'?empty??null:null;
     if(!drafts.length&&!emptyReason)throw new KbJobError('KB_PLAN_INCOMPLETE',false);
     const plan=identifyChunks(build,drafts);
     const retired=build.status==='deleted'||build.cleanup_status==='ready';
     const resuming=build.planned&&!retired;
     if(resuming&&build.chunk_count!==plan.length)throw new KbJobError('KB_PLAN_CHANGED',false);
     if(!resuming){
      let reusedChunkCount=0;
      await lock.transaction(async tx=>{await check(tx);
       if(retired)await tx.query(`DELETE FROM ${chunks} WHERE build_id=$1`,[id]);
       for(let offset=0;offset<plan.length;offset+=chunkWriteBatchSize){
        signal.throwIfAborted();
        const batch=plan.slice(offset,offset+chunkWriteBatchSize);
        // EXISTS keeps both the lookup input and result bounded even when many
        // historical builds reference the same reusable point.
        // An unpublished asset build may already have lost points to cleanup.
        const assetProof=sourceType==='content_asset'?" AND b.published AND b.status='ready' AND c.input_hash=requested.input_hash":'';
        const reusable=new Set((mode==='hybrid'||build.snapshot.indexLayout==='sparse-v1')?(await tx.query<{point_id:string}>(`SELECT requested.point_id
         FROM unnest($1::text[],$5::text[],$6::text[]) AS requested(point_id,content_hash,input_hash)
         WHERE EXISTS(SELECT 1 FROM ${chunks} c JOIN ${builds} b ON b.id=c.build_id
          WHERE c.point_id=requested.point_id AND c.index_status='ready' AND b.source_id=$2 AND b.user_id=$3 AND b.config_hash=$4
           AND b.cleanup_status<>'ready' AND c.content_hash=requested.content_hash${assetProof})`,
         [batch.map(row=>row.pointId),source.id,source.userId,build.config_hash,batch.map(row=>row.draft.contentHash),batch.map(row=>row.draft.inputHash)])).rows.map(row=>row.point_id):[]);
        reusedChunkCount+=reusable.size;
        const values:unknown[]=[];
        const records=batch.map(({draft,pointId})=>{
         const fields=[id,draft.ordinal,pointId,draft.start,draft.end,draft.contentHash,draft.charCount,reusable.has(pointId)?'ready':'pending',...(sourceType==='content_asset'?[draft.coreStart,draft.coreEnd,draft.sectionId,draft.inputHash,draft.tokenCount]:[])];
         const start=values.length;values.push(...fields);return '('+fields.map((_,i)=>'$'+(start+i+1)).join(',')+')';
        });
        const inserted=await tx.query(`INSERT INTO ${chunks}(build_id,ordinal,point_id,source_start,source_end,content_hash,char_count,index_status${sourceType==='content_asset'?',core_start,core_end,section_id,input_hash,token_count':''}) VALUES ${records.join(',')} ON CONFLICT(build_id,ordinal) DO NOTHING`,values);
        if(inserted.rowCount!==batch.length)throw new KbJobError('KB_PLAN_INCOMPLETE',false);
       }
       await tx.query(`UPDATE ${builds} SET planned=true,chunk_count=$2,status='indexing',cleanup_status='pending',toc=$3::jsonb,toc_status='ready',updated_at=now()${sourceType==='content_asset'?',empty_plan_reason=NULL':''} WHERE id=$1`,[id,plan.length,JSON.stringify(structure?.toc??[])]);
      });
      if(sourceType==='content_asset')logAssetIndexPlan(plan.length,reusedChunkCount,attempt.task.trace_id);
     }
     // Ready rows are part of a resumed plan's evidence, including reused points.
     const rows=(await this.pool.query<StoredChunk>(`SELECT ordinal,point_id,source_start,source_end,content_hash,index_status${sourceType==='content_asset'?',input_hash':''}
      FROM ${chunks} WHERE build_id=$1 ${resuming?'':"AND index_status<>'ready'"} ORDER BY ordinal LIMIT $2`,[id,plan.length+1])).rows;
     if(resuming&&rows.length!==plan.length)throw new KbJobError('KB_PLAN_INCOMPLETE',false);
     const pending=rows.flatMap(row=>{
      const expected=plan[row.ordinal];
      if(!expected||!matchesStoredChunk(row,expected,mode==='hybrid'))throw new KbJobError('KB_PLAN_CHANGED',false);
      return row.index_status==='ready'?[]:[expected];
     });
     await lock.transaction(check);
     const recovered=resuming?await this.restoreAcknowledged(build,source,index,pending,signal):new Set<string>();
     const remaining=pending.filter(point=>!recovered.has(point.pointId));
     const items=await writeKnowledgePoints(build,source,index,remaining,tokenizer,
      ()=>this.dependencies.embedding?.(build.snapshot)??kbEmbedding(this.config,build.snapshot),signal);
     const indexedIds=[...recovered,...items.filter(item=>item.status==='indexed').map(item=>item.id)];
     await lock.transaction(async tx=>{
      await check(tx);
      if(indexedIds.length){
       const updated=await tx.query(`UPDATE ${chunks} SET index_status='ready' WHERE build_id=$1 AND point_id=ANY($2::text[])`,[id,indexedIds]);
       if(updated.rowCount!==indexedIds.length)throw new KbJobError('KB_PLAN_INCOMPLETE',false);
      }
     });
     const failed=items.filter(item=>item.status==='failed');
     if(failed.length)throw new KbJobError('KB_INDEX_PARTIAL_FAILURE',mode==='keyword'||failed.every(item=>item.retryable));
     if(assetMetadata){
      const state=await transaction(this.pool,tx=>sourceState(tx,build,false,'status'));
      if(state.deleted||state.revision!==build.source_revision)throw new KbJobError('KB_SOURCE_SUPERSEDED',false);
      if(state.assetMetadata&&(pending.length!==plan.length||build.planned
       ||state.assetMetadata.updatedAt!==assetMetadata.updatedAt||state.assetMetadata.assetKind!==assetMetadata.assetKind)){
       await this.updateMetadata(requireIndexKind(index,'hybrid'),id,{...state.assetMetadata,buildId:id},signal);
      }
     }
     await lock.transaction(async tx=>{await check(tx);
      const persisted=await persistedPlanState(tx,sourceType,id);
      // The primary key makes ordinals unique. Count and both endpoints prove there are no gaps.
      if(!persisted?.planned||persisted.chunk_count!==plan.length||persisted.total!==plan.length
       ||(plan.length>0&&(persisted.first!==0||persisted.last!==plan.length-1)))throw new KbJobError('KB_PLAN_INCOMPLETE',false);
      if(persisted.ready!==plan.length)throw new KbJobError('KB_INDEX_INCOMPLETE');
      await tx.query(`UPDATE ${builds} SET published=false,status='superseded',updated_at=now() WHERE source_type=$1 AND source_id=$2 AND published AND id<>$3`,[source.type,source.id,id]);
      await tx.query(`UPDATE ${builds} SET published=true,status='ready',cleanup_status='pending',error_code=NULL,updated_at=now()${sourceType==='content_asset'?',empty_plan_reason=$2':''} WHERE id=$1`,sourceType==='content_asset'?[id,emptyReason]:[id]);
      await this.lease(tx,attempt);
     });
    }else await lock.transaction(check);
    await this.cleanupLocked(sourceType,build.source_id,attempt,lock);
    return {digest:build.content_hash,bytes:Buffer.byteLength(source.content)};
   }catch(error){
    if(!signal.aborted&&!(error instanceof KbJobError&&error.code==='KB_LEASE_LOST'))await lock.transaction(async tx=>{
     if(!await this.ownsLease(tx,attempt))return;
     await tx.query(
      `UPDATE ${builds} SET status='failed',error_code=$2,updated_at=now()
       WHERE id=$1 AND NOT published AND task_id=$3 AND status IN ('pending','indexing','failed')`,
      [id,error instanceof KbJobError?error.code:'KB_INDEX_FAILED',attempt.task.id]);
     await this.lease(tx,attempt);
    });
    throw error;
   }
   finally{await index?.close();}
 }
 async cleanup(type:KbSourceType,id:string,attempt:Attempt){
  return withKbSourceLock(this.pool,type,id,attempt.signal,async lock=>{
   await this.cleanupLocked(type,id,attempt,lock);
   return {digest:digest(type+id),bytes:0};
  });
 }
 private async cleanupLocked(type:KbSourceType,id:string,attempt:Attempt,lock:KbSourceLock){
  const {builds}=tablesForSource(type);
  const scope={source_type:type,source_id:id,user_id:attempt.task.user_id!,workspace_id:attempt.task.workspace_id!};
  const state=await lock.transaction(async tx=>{
   await this.lease(tx,attempt);
   const s=await sourceState(tx,scope,true,'status');
   const changed=type==='content_asset'?' AND (published OR status IS DISTINCT FROM $4)':'';
   await tx.query(`UPDATE ${builds} SET published=false,status=$4 WHERE source_type=$1 AND source_id=$2 AND user_id=$3
    AND ${type==='content_asset'?'$7::uuid IS NULL':'workspace_id=$7'} AND (source_revision<>$5 OR $6)${changed}`,
    [type,id,scope.user_id,s.deleted?'deleted':'superseded',s.revision,s.deleted||Boolean(s.fileDocumentId),scope.workspace_id]);
   await this.lease(tx,attempt);
   return s;
  });
  let after:string|null=null;
  for(;;){
   lock.signal.throwIfAborted();
   const retired:KbBuild[]=(await this.pool.query<KbBuild>(`SELECT * FROM ${builds} WHERE source_type=$1 AND source_id=$2
    AND user_id=$3 AND ${type==='content_asset'?'$4::uuid IS NULL':'workspace_id=$4'} AND NOT published
    AND cleanup_status<>'ready' AND (source_revision<>$5 OR $6 OR status='superseded')
    AND ($7::uuid IS NULL OR id>$7) ORDER BY id LIMIT 32`,[type,id,scope.user_id,scope.workspace_id,state.revision,state.deleted||Boolean(state.fileDocumentId),after])).rows;
   for(const build of retired)await this.cleanRetiredBuild(build,attempt,lock);
   if(retired.length<32)return;
   after=retired.at(-1)!.id;
  }
 }

 private async cleanRetiredBuild(build:KbBuild,attempt:Attempt,lock:KbSourceLock){
  const {builds,chunks}=tablesForSource(build.source_type),{signal}=lock;
  const target=build.snapshot.target;
  let index:HybridIndex|KeywordIndex|undefined,after=-1;
  try{
   for(;;){
    const page=await lock.transaction(async tx=>{
     await this.lease(tx,attempt);
     // A point can survive a configuration change on the same collection.
     // Protect live references and partial plans that may be replayed.
     return (await tx.query<{point_id:string;ordinal:number;removable:boolean}>(`SELECT c.point_id,c.ordinal,
      NOT EXISTS(SELECT 1 FROM ${chunks} live JOIN ${builds} lb ON lb.id=live.build_id
       WHERE live.point_id=c.point_id AND lb.id<>$1 AND ${sameIndexTarget('lb',3)}
       AND (lb.published OR lb.status IN ('pending','indexing','ready')
        OR (lb.status='failed' AND lb.planned AND lb.cleanup_status<>'ready' AND live.index_status='ready'))) AS removable
      FROM ${chunks} c WHERE c.build_id=$1 AND c.ordinal>$2 ORDER BY c.ordinal LIMIT 128`,
     [build.id,after,target.connectionId,target.database,target.collection])).rows;
    });
    const ids=page.filter(point=>point.removable).map(point=>point.point_id);
    if(ids.length){
     signal.throwIfAborted();
     index??=this.index(build.snapshot);
     // Deleting a missing ID succeeds. Replaying the protected batch also covers a lost acknowledgement.
     await index.deletePoints(ids,{signal});
    }
    if(page.length<128)break;
    after=page.at(-1)!.ordinal;
   }
   await lock.transaction(async tx=>{
    await this.lease(tx,attempt);
    await tx.query(`UPDATE ${builds} SET cleanup_status='ready' WHERE id=$1 AND task_id=$2
     AND NOT published AND status=$3`,[build.id,build.task_id,build.status]);
    await this.lease(tx,attempt);
   });
  }finally{await index?.close();}
 }
}
