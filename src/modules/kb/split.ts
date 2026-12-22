import { digest } from '../../lib/crypto.js';
import { type AssetKind } from '../../contracts/asset-kind.js';
import { kbImages } from '../../lib/kb-images.js';
import { analyzeDocumentStructure } from '../../lib/document-processing/structure.js';
import { chunkRanges, type ChunkRange } from '../../lib/document-processing/chunk-structure.js';
import { indexContext, indexTextProjection, meaningfulIndexText } from '../../lib/document-processing/index-text.js';
import { CHUNK_RULE_VERSION, characterCount, splitSourceSpans, validateChunkRules, type SourceSpan } from '../../lib/document-processing/source-spans.js';
import type { DocumentStructure, TokenCounter } from '../../lib/document-processing/types.js';
import type { IndexMode, KbSnapshot } from './types.js';

export function knowledgeChunkRules(mode: IndexMode): KbSnapshot['rules'] {
  return {maxChars:mode==='hybrid'?800:2000,overlapChars:mode==='hybrid'?50:0,version:CHUNK_RULE_VERSION};
}

export interface KbDraft {
  ordinal: number; start: number; end: number; coreStart: number; coreEnd: number;
  sectionId: string | null; headingPath: string[]; content: string;
  embeddingText: string; sparseText: string;
  contentHash: string; inputHash: string; charCount: number; tokenCount: number;
}

const concatenate = (...parts:string[])=>parts.filter(Boolean).join('\n\n');

/** Both modes preserve original UTF-16 positions. Keyword never receives a tokenizer. */
export async function splitKnowledgeContent(content: string, mode: IndexMode, options: {
  format?:'text'|'markdown'; structure?:DocumentStructure; assetKind?:AssetKind; tokenizer?:TokenCounter; signal?:AbortSignal;
  rules?: KbSnapshot['rules'];
} = {}): Promise<{chunks:KbDraft[];structure?:DocumentStructure;emptyReason?:'no_model_input'}> {
  options.signal?.throwIfAborted();
  const rules=options.rules??knowledgeChunkRules(mode), format=options.format??'markdown';
  validateChunkRules(rules);
  if(mode==='hybrid'&&!options.tokenizer)throw new Error('KB_TOKENIZER_REQUIRED');
  const structure=options.structure??await analyzeDocumentStructure(content,{format});
  const images=mode==='hybrid'&&/<kbimage\b/iu.test(content)?kbImages(content):[];
  const project=indexTextProjection(content,images);
  const ranges:ChunkRange[]=mode==='hybrid'?chunkRanges(content,structure,format,options.assetKind,images):structure.ranges;
  const chunks:KbDraft[]=[];
  const inputBudget=mode==='hybrid'?Math.min(options.tokenizer!.maxInputTokens,8192):0;

  async function addSpan(range:ChunkRange,span:SourceSpan):Promise<void>{
    options.signal?.throwIfAborted();
    const raw=content.slice(span.start,span.end);
    if(!raw.trim())return;
    let dense=raw,sparse=raw,tokens=0;
    if(mode==='hybrid'){
      if(!meaningfulIndexText(project(span.coreStart,span.coreEnd)))return;
      const projected=project(span.start,span.end);
      const headingInSource=range.headingStart!==undefined && range.headingEnd!==undefined
        && span.start<=range.headingStart && span.end>=range.headingEnd;
      const headings=headingInSource?range.headingPath.slice(0,-1):range.headingPath;
      const table=range.table && !(span.start<=range.table.start && span.end>=range.table.end)
        ?project(range.table.start,range.table.end):undefined;
      const prefix=indexContext(headings,table);
      dense=concatenate(prefix.headings,prefix.table,projected);
      sparse=concatenate(prefix.table,projected);
      tokens=await options.tokenizer!.count(dense);
      // First remove generated context. With the configured UTF-8 upper bound,
      // an 800-code-point core always fits the stored input limit.
      if(tokens>inputBudget){dense=projected;tokens=await options.tokenizer!.count(dense);}
      if(tokens>inputBudget){
        const count=characterCount(content.slice(span.coreStart,span.coreEnd));
        if(span.start<span.coreStart){
          return addSpan(range,{...span,start:span.coreStart});
        }
        if(count<=1)throw new Error('KB_MODEL_INPUT_TOO_LONG');
        // A caller supplying a smaller model budget still gets the same library
        // and exact source offsets. No separate text cutting algorithm.
        const smaller={...rules,maxChars:Math.max(1,Math.floor(count/2)),overlapChars:0};
        for(const child of await splitSourceSpans(content,span.coreStart,span.coreEnd,smaller,options.signal)){
          await addSpan(range,child);
        }
        return;
      }
    }
    chunks.push({...span,ordinal:chunks.length,sectionId:range.sectionId,headingPath:range.headingPath,content:raw,
      embeddingText:dense,sparseText:sparse,contentHash:digest(raw),
      inputHash:mode==='hybrid'?digest(JSON.stringify([dense,sparse])):digest(raw),
      charCount:characterCount(raw),tokenCount:tokens});
  }

  for(const range of ranges){
    if(mode==='hybrid'&&!meaningfulIndexText(project(range.sourceStart,range.sourceEnd)))continue;
    const spans=await splitSourceSpans(content,range.sourceStart,range.sourceEnd,rules,options.signal);
    // Short heading-only chunks are common when the following paragraph is
    // overlong. The title is already present in every following dense input.
    // Keep the heading with the first body span if space permits, and otherwise
    // avoid an isolated heading embedding (the PG original remains complete).
    if(mode==='hybrid' && spans.length>1 && range.headingStart===range.sourceStart && range.headingEnd!==undefined){
      const first=spans[0]!,next=spans[1]!;
      const headingLength=characterCount(content.slice(first.coreStart,range.headingEnd));
      if(headingLength<=rules.maxChars/4 && first.coreEnd>=range.headingEnd &&
        !content.slice(range.headingEnd,first.coreEnd).trim() && meaningfulIndexText(project(next.start,next.end))){
        spans.shift();
        if(characterCount(content.slice(first.start,next.end))<=rules.maxChars){
          next.start=next.coreStart=first.coreStart;
        }
      }
    }
    for(const span of spans)await addSpan(range,span);
  }
  options.signal?.throwIfAborted();
  if(mode==='hybrid'&&!chunks.length&&!meaningfulIndexText(project(0,content.length))){
    return {chunks,structure,emptyReason:'no_model_input'};
  }
  return {chunks,...(mode==='hybrid'?{structure}:{})};
}
