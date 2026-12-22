import { indexChunks, type BoundVectorStoreAdapter, type EmbeddingAdapter, type IndexItemResult } from '../../lib/rag-indexing/index.js';
import { requireIndexKind } from '../../lib/search-index/factory.js';
import { indexKeywordChunks } from '../../lib/search-index/keyword-indexing.js';
import type { HybridIndex, KeywordIndex } from '../../lib/search-index/types.js';
import type { TokenCounter } from '../../lib/document-processing/types.js';
import type { identifyChunks } from './plan.js';
import type { KbBuild, KbSource } from './types.js';

/** The same bounded writer is used for queued ingestion and a verified repair. */
export async function writeKnowledgePoints(build:KbBuild, source:KbSource, index:KeywordIndex|HybridIndex,
  points:ReturnType<typeof identifyChunks>, tokenizer:TokenCounter|undefined, embedding:()=>EmbeddingAdapter,signal:AbortSignal):Promise<IndexItemResult[]> {
  if(!points.length)return [];
  const writes=new Set<Promise<void>>();
  const write=(work:Promise<void>)=>{writes.add(work);void work.finally(()=>writes.delete(work)).catch(()=>{});return work;};
  const ownership={sourceId:source.id,sourceType:source.type,userId:source.userId,...(source.workspaceId?{workspaceId:source.workspaceId}:{})};
  try{
    if(build.snapshot.mode==='hybrid'){
      const hybrid=requireIndexKind(index,'hybrid');
      const assetMetadata=build.snapshot.assetMetadata&&source.assetMetadata?{...source.assetMetadata,buildId:build.id}:undefined;
      const records=points.map(({draft,pointId})=>({id:pointId,embeddingText:draft.embeddingText,
        metadata:{content:draft.content,sparseText:draft.sparseText}}));
      const store:BoundVectorStoreAdapter={target:build.snapshot.target,upsert:(rows,options)=>write(hybrid.upsert(rows.map(row=>({
        ...ownership,id:row.id,content:String(row.metadata.content),embedding:row.embedding,
        ...(build.snapshot.indexLayout==='sparse-v1'?{sparseText:String(row.metadata.sparseText)}:{}),
        ...(assetMetadata?{assetMetadata}:{}),
      })),options)),delete:async(selector,options)=>{
        if(!selector.ids)throw new Error('KB_POINT_IDS_REQUIRED');
        await index.deletePoints(selector.ids,options);
      }};
      return (await indexChunks(records,{embeddingAdapter:embedding(),tokenizer:tokenizer!,vectorStoreAdapter:store,
        signal,options:{...build.snapshot.indexing,maxEmbeddingTokens:tokenizer!.maxInputTokens}})).items;
    }
    const keyword=requireIndexKind(index,'keyword');
    return await indexKeywordChunks(points.map(({draft,pointId})=>({...ownership,id:pointId,content:draft.content})),
      {upsert:(rows,options)=>write(keyword.upsert(rows,options))},{...build.snapshot.indexing,maxContentChars:build.snapshot.rules.maxChars,signal});
  }finally{
    // Even an aborted RPC can still commit. Keep the source lock through settlement.
    await Promise.allSettled([...writes]);
  }
}
