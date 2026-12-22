import type pg from 'pg';
import type { AppConfig } from '../../config/config.js';
import { DomainError } from '../identity/store.js';
import { terminal } from '../tasks/model.js';
import { requireIndexKind } from '../../lib/search-index/factory.js';
import type { EmbeddingAdapter } from '../../lib/rag-indexing/index.js';
import { assetPointMetadataFields,auditMaxPageSize,auditPrimary,expectedBuildPoints,expectedPointsById,mismatchedPointFields,
  type ExpectedPoint,type PointInspection } from './consistency.js';
import { identifyChunks,matchesStoredChunk } from './plan.js';
import { kbEmbedding,kbTokenizer,knowledgeIndex,snapshotForSource,type IndexFactory } from './profile.js';
import { persistedPlanState,sourceContent,sourceState } from './repository.js';
import { selectedBuild,type KbSourceSelector } from './source-status.js';
import { withKbSourceLock,type KbSourceLock } from './source-lock.js';
import { splitKnowledgeContent } from './split.js';
import { CHUNK_RULE_VERSION } from '../../lib/document-processing/source-spans.js';
import { writeKnowledgePoints } from './write-points.js';

type Selection = { buildId: string; revision: string };
type RepairOptions = {
  inspect: PointInspection; apply?: boolean; signal?: AbortSignal; index?: IndexFactory;
  embedding?: () => EmbeddingAdapter;
};

/** Revalidate a single published plan and restore only its discrepant points. */
export async function repairKbSource(pool:pg.Pool,config:AppConfig,source:KbSourceSelector,
  selection:Selection,options:RepairOptions){
  const target=snapshotForSource(config,source.type,'markdown'), key=auditPrimary(target);
  const pointMap=(rows:Awaited<ReturnType<PointInspection['lookup']>>)=>new Map(rows.map(row=>[String(row[key]),row]));
  const publishedBuild=async(tx:Pick<pg.Client,'query'>)=>{
    const build=await selectedBuild(tx,source,target,selection.revision,selection.buildId);
    if(!build?.published||build.status!=='ready')throw new DomainError(409,'KB_REPAIR_PUBLICATION_CHANGED');
    if(build.task_state&&!terminal(build.task_state))throw new DomainError(409,'KB_REPAIR_BUILD_BUSY');
    return build;
  };
  const run=async (signal:AbortSignal,lock?:KbSourceLock)=>{
    const initial=await publishedBuild(pool);
    const canonical=await sourceContent(pool,config,initial,signal).catch(error=>{
      if(error instanceof DomainError&&error.code==='KB_SOURCE_SUPERSEDED')throw new DomainError(409,'KB_REPAIR_PUBLICATION_CHANGED');
      throw error;
    });
    if(initial.snapshot.rules.version!==CHUNK_RULE_VERSION)throw new DomainError(409,'KB_REPAIR_PLAN_INVALID');
    const tokenizer=initial.snapshot.mode==='hybrid'?await kbTokenizer(initial.snapshot):undefined;
    const {chunks}=await splitKnowledgeContent(canonical.content,initial.snapshot.mode,
      {format:canonical.format,assetKind:canonical.assetMetadata?.assetKind,signal,rules:initial.snapshot.rules,...(tokenizer?{tokenizer}:{})});
    const plan=identifyChunks(initial,chunks);
    const persisted=await persistedPlanState(pool,source.type,initial.id);
    if(!persisted?.planned||persisted.chunk_count!==plan.length||persisted.total!==plan.length||persisted.ready!==plan.length
      ||(plan.length?(persisted.first!==0||persisted.last!==plan.length-1):initial.empty_plan_reason!=='no_model_input'))
      throw new DomainError(409,'KB_REPAIR_PLAN_INVALID');
    const repairs: Array<{point:ExpectedPoint;metadataOnly:boolean}>=[];
    let detected=0,visited=0,after=-1;
    for(;;){
      signal.throwIfAborted();
      const points=await expectedBuildPoints(pool,source.type,target,initial.id,after,auditMaxPageSize);
      if(!points.length)break;
      const remote=pointMap(await options.inspect.lookup(points.map(point=>point.point_id)));
      for(const point of points){
        const expected=plan[point.ordinal];
        if(!expected||!matchesStoredChunk(point,expected,initial.snapshot.mode==='hybrid'))
          throw new DomainError(409,'KB_REPAIR_PLAN_INVALID');
        const row=remote.get(point.point_id);
        const fields=row?mismatchedPointFields(target,point,row):undefined;
        if(!fields||fields.length){
          detected++;
          if(repairs.length<auditMaxPageSize){
            const metadataOnly=Boolean(target.assetMetadata&&fields?.every(field=>assetPointMetadataFields.has(field)));
            repairs.push({point,metadataOnly});
          }
        }
      }
      visited+=points.length;
      after=points.at(-1)!.ordinal;
    }
    if(visited!==plan.length)throw new DomainError(409,'KB_REPAIR_PUBLICATION_CHANGED');
    const finish=(rewritten=0,metadataOnly=0)=>{
      const remaining=detected-rewritten-metadataOnly;
      return {sourceId:source.id,buildId:initial.id,sourceRevision:selection.revision,checked:visited,detected,rewritten,metadataOnly,
        remaining,indexState:remaining?'degraded':visited?'verified':'no_points',pointIds:repairs.map(({point})=>point.point_id)};
    };
    if(!lock||!repairs.length)return finish();
    // Discovery already ran with the same lock used by index writers and cleanup.
    // The application can still change the source, so check its publication around the write.
    const checkPublication=async(tx:pg.Client)=>{
      const build=await publishedBuild(tx);
      const state=await sourceState(tx,build,true,'status');
      if(state.deleted||state.revision!==selection.revision||build.content_hash!==initial.content_hash)
        throw new DomainError(409,'KB_REPAIR_PUBLICATION_CHANGED');
      return state;
    };
    const repairedIds=repairs.map(({point})=>point.point_id);
    const state=await lock.transaction(async tx=>{
      const state=await checkPublication(tx);
      // Ingestion can change document visibility without using the index lock.
      const expected=await expectedPointsById(tx,source.type,target,repairedIds,initial.id);
      if(expected.length!==repairedIds.length)throw new DomainError(409,'KB_REPAIR_PUBLICATION_CHANGED');
      return state;
    });
    const index=options.index?.(initial.snapshot)??knowledgeIndex(config,initial.snapshot,undefined,pool);
    try{
      const hybrid=target.assetMetadata?requireIndexKind(index,'hybrid'):undefined;
      const assetMetadata=state.assetMetadata&&{...state.assetMetadata,buildId:initial.id};
      if(target.assetMetadata)canonical.assetMetadata=state.assetMetadata;
      const writes:ExpectedPoint[]=[],metadata:string[]=[];
      for(const {point,metadataOnly} of repairs){
        if(metadataOnly&&hybrid?.updateAssetMetadata&&assetMetadata)metadata.push(point.point_id);
        else writes.push(point);
      }
      if(hybrid?.updateAssetMetadata&&assetMetadata&&metadata.length){
        await hybrid.updateAssetMetadata(metadata,assetMetadata,{signal});
      }
      if(writes.length){
        const outcome=await writeKnowledgePoints(initial,canonical,index,writes.map(point=>plan[point.ordinal]!),tokenizer,
          options.embedding??(()=>kbEmbedding(config,initial.snapshot)),signal);
        if(outcome.some(item=>item.status!=='indexed')||outcome.length!==writes.length)throw new Error('KB_REPAIR_WRITE_INCOMPLETE');
      }
      const actual=pointMap(await options.inspect.lookup(repairedIds));
      await lock.transaction(async tx=>{
        await checkPublication(tx);
        const expected=await expectedPointsById(tx,source.type,target,repairedIds,initial.id);
        if(expected.length!==repairedIds.length||expected.some(point=>{
          const row=actual.get(point.point_id);
          return !row||mismatchedPointFields(target,point,row).length;
        }))throw new Error('KB_REPAIR_READBACK_FAILED');
      });
      return finish(writes.length,metadata.length);
    }finally{await index.close();}
  };
  const timeout=AbortSignal.timeout(60_000);
  const signal=options.signal?AbortSignal.any([options.signal,timeout]):timeout;
  if(!options.apply)return run(signal);
  return withKbSourceLock(pool,source.type,source.id,signal,lock=>run(lock.signal,lock));
}
