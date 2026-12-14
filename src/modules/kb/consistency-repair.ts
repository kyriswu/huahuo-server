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
import { withKbSourceLock } from './source-lock.js';
import { splitKnowledgeContent } from './split.js';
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
  const run=async (read:(work:(tx:pg.Client|pg.Pool)=>Promise<void>)=>Promise<void>,signal:AbortSignal)=>{
    const checkedBuild=async (tx:pg.Client|pg.Pool,lockSource=false)=>{
      const build=await selectedBuild(tx,source,target,selection.revision,selection.buildId);
      if(!build?.published||build.status!=='ready')throw new DomainError(409,'KB_REPAIR_PUBLICATION_CHANGED');
      if(build.task_state&&!terminal(build.task_state))throw new DomainError(409,'KB_REPAIR_BUILD_BUSY');
      const state=await sourceState(tx,build,lockSource,'status');
      if(state.deleted||state.revision!==selection.revision)throw new DomainError(409,'KB_REPAIR_PUBLICATION_CHANGED');
      return {build,state};
    };
    const {build:initial}=await checkedBuild(pool);
    const canonical=await sourceContent(pool,config,initial,signal);
    const tokenizer=initial.snapshot.mode==='hybrid'?await kbTokenizer(initial.snapshot):undefined;
    const {chunks}=await splitKnowledgeContent(canonical.content,initial.snapshot.mode,
      {format:canonical.format,signal,...(tokenizer?{tokenizer}:{})});
    const plan=identifyChunks(initial,chunks);
    const persisted=await persistedPlanState(pool,source.type,initial.id);
    if(!persisted?.planned||persisted.chunk_count!==plan.length||persisted.total!==plan.length||persisted.ready!==plan.length
      ||(plan.length?(persisted.first!==0||persisted.last!==plan.length-1):initial.empty_plan_reason!=='no_model_input'))
      throw new DomainError(409,'KB_REPAIR_PLAN_INVALID');
    const mismatches=new Map<string,ExpectedPoint>();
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
        if(!row||mismatchedPointFields(target,point,row).length){
          detected++;
          if(mismatches.size<auditMaxPageSize)mismatches.set(point.point_id,point);
        }
      }
      visited+=points.length;
      after=points.at(-1)!.ordinal;
    }
    if(visited!==plan.length)throw new DomainError(409,'KB_REPAIR_PUBLICATION_CHANGED');
    const finish=(rewritten=0,metadataOnly=0,alreadyRestored=0)=>{
      const remaining=detected-rewritten-metadataOnly-alreadyRestored;
      return {sourceId:source.id,buildId:initial.id,sourceRevision:selection.revision,checked:visited,detected,rewritten,metadataOnly,
        remaining,indexState:remaining?'degraded':visited?'verified':'no_points',pointIds:[...mismatches.keys()]};
    };
    if(!options.apply||!mismatches.size)return finish();
    const ids=[...mismatches.keys()];
    // Another process may have repaired the point after discovery. Re-read both
    // stores, under the source lock, before spending the write budget.
    const confirmed=pointMap(await options.inspect.lookup(ids));
    const current=await expectedPointsById(pool,source.type,target,ids,initial.id);
    if(current.length!==ids.length)throw new DomainError(409,'KB_REPAIR_PUBLICATION_CHANGED');
    const writes:ExpectedPoint[]=[],metadata:ExpectedPoint[]=[];
    for(const point of current){
      const row=confirmed.get(point.point_id);
      if(!row){writes.push(point);continue;}
      const fields=mismatchedPointFields(target,point,row);
      if(fields.length)(target.assetMetadata&&fields.every(field=>assetPointMetadataFields.has(field))?metadata:writes).push(point);
    }
    const cleared=current.length-writes.length-metadata.length;
    if(!writes.length&&!metadata.length)return finish(0,0,cleared);
    await read(async tx=>{
      const {build,state}=await checkedBuild(tx,true);
      if(build.content_hash!==initial.content_hash)throw new DomainError(409,'KB_REPAIR_PUBLICATION_CHANGED');
      if(target.assetMetadata)canonical.assetMetadata=state.assetMetadata;
    });
    const index=options.index?.(initial.snapshot)??knowledgeIndex(config,initial.snapshot,undefined,pool);
    try{
      if(metadata.length){
        const hybrid=requireIndexKind(index,'hybrid');
        if(hybrid.updateAssetMetadata&&canonical.assetMetadata){
          await hybrid.updateAssetMetadata(metadata.map(point=>point.point_id),{...canonical.assetMetadata,buildId:initial.id},{signal});
        }else{writes.push(...metadata);metadata.length=0;}
      }
      if(writes.length){
        const outcome=await writeKnowledgePoints(initial,canonical,index,writes.map(point=>plan[point.ordinal]!),tokenizer,
          options.embedding??(()=>kbEmbedding(config,initial.snapshot)),signal);
        if(outcome.some(item=>item.status!=='indexed')||outcome.length!==writes.length)throw new Error('KB_REPAIR_WRITE_INCOMPLETE');
      }
      await read(async tx=>{await checkedBuild(tx,true);});
      const repairedIds=[...writes,...metadata].map(point=>point.point_id);
      const actual=pointMap(await options.inspect.lookup(repairedIds));
      const expected=await expectedPointsById(pool,source.type,target,repairedIds,initial.id);
      if(expected.length!==repairedIds.length||expected.some(point=>{
        const row=actual.get(point.point_id);
        return !row||mismatchedPointFields(target,point,row).length;
      }))throw new Error('KB_REPAIR_READBACK_FAILED');
      return finish(writes.length,metadata.length,cleared);
    }finally{await index.close();}
  };
  const timeout=AbortSignal.timeout(60_000);
  const signal=options.signal?AbortSignal.any([options.signal,timeout]):timeout;
  if(!options.apply)return run(work=>work(pool),signal);
  return withKbSourceLock(pool,source.type,source.id,signal,lock=>run(work=>lock.transaction(work),lock.signal));
}
