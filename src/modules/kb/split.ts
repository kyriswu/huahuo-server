import { digest } from '../../lib/crypto.js';
import { analyzeDocumentStructure } from '../../lib/document-processing/structure.js';
import type { DocumentStructure, TokenCounter } from '../../lib/document-processing/types.js';

import type { IndexMode, KbSnapshot } from './types.js';

export function knowledgeChunkRules(mode: IndexMode): KbSnapshot['rules'] {
  return {maxChars:mode==='hybrid'?800:2000,overlapChars:mode==='hybrid'?50:0,version:'paragraph-sections'};
}

export interface KbDraft {
  ordinal: number; start: number; end: number; coreStart: number; coreEnd: number;
  sectionId: string | null; headingPath: string[]; content: string; embeddingText: string;
  contentHash: string; inputHash: string; charCount: number; tokenCount: number;
}
function boundaries(text: string, start: number, end: number,limit=Number.POSITIVE_INFINITY): number[] {
  const result = [start]; let at = start;
  for (const char of text.slice(start,Math.min(end,start+limit*2))) { if(result.length>limit)break;at += char.length; result.push(at); }
  return result;
}
function paragraphs(content: string, start: number, end: number) {
  const ranges: Array<{sourceStart:number;sourceEnd:number;sectionId:null;headingPath:string[]}> = [];
  let at=start;
  for(const match of content.slice(start,end).matchAll(/(?:\r?\n)[\t ]*(?:\r?\n)+/gu)){
    const next=start+match.index+match[0].length;
    ranges.push({sourceStart:at,sourceEnd:next,sectionId:null,headingPath:[]});at=next;
  }
  if(at<end)ranges.push({sourceStart:at,sourceEnd:end,sectionId:null,headingPath:[]});
  return ranges;
}
function cut(content: string, start: number, limit: number, end: number): number {
  if(limit>=end)return end;
  const window=content.slice(start,limit);
  const paragraph=[...window.matchAll(/\r?\n[\t ]*\r?\n/gu)].at(-1);
  if(paragraph)return start+paragraph.index+paragraph[0].length;
  const sentence=[...window.matchAll(/[。！？；]|[.!?;](?:\s|$)|\n/gu)].at(-1);
  return sentence ? start+sentence.index+sentence[0].length : limit;
}
/** Embedding carries stable Resource identifiers and OCR, never a signed URL. */
export function embeddingText(content: string, headings: string[]): string {
  return (headings.length ? headings.join(' > ')+'\n\n' : '') + content
    .replace(/data:[^\s)]+/giu,'')
    .replace(/https?:\/\/[^\s)]+/giu,'');
}
/** Both modes preserve original UTF-16 positions. Keyword never receives a tokenizer. */
export async function splitKnowledgeContent(content: string, mode: IndexMode, options: {
  format?:'text'|'markdown'; structure?:DocumentStructure; tokenizer?:TokenCounter; signal?:AbortSignal;
  rules?: KbSnapshot['rules'];
} = {}): Promise<{chunks:KbDraft[];structure?:DocumentStructure}> {
  options.signal?.throwIfAborted();
  const {maxChars:max,overlapChars}=options.rules??knowledgeChunkRules(mode);
  const structure=mode==='hybrid' ? options.structure ?? await analyzeDocumentStructure(content,{format:options.format??'markdown'}) : undefined;
  const ranges=structure?.toc.length ? structure.ranges : paragraphs(content,0,content.length);
  const chunks:KbDraft[]=[];
  if(mode==='hybrid'&&!options.tokenizer)throw new Error('KB_TOKENIZER_REQUIRED');
  // The asset chunk table caps token_count even when the provider accepts more.
  const inputBudget=mode==='hybrid'?Math.min(options.tokenizer!.maxInputTokens,8192):0;
  for(const range of ranges){
    // An isolated long URL can straddle a chunk boundary and leave a searchable tail.
    if(mode==='hybrid'&&range.sourceEnd-range.sourceStart>max
      &&!embeddingText(content.slice(range.sourceStart,range.sourceEnd),range.headingPath).trim())continue;
    let cursor=range.sourceStart;
    while(cursor<range.sourceEnd){
      options.signal?.throwIfAborted();
      const previous=chunks.at(-1);
      let start=cursor;
      if(mode==='hybrid'&&previous&&previous.coreEnd===cursor&&previous.coreStart>=range.sourceStart){
        const overlap=boundaries(content,previous.coreStart,cursor);
        start=overlap[Math.max(0,overlap.length-1-overlapChars)]!;
      }
      const points=boundaries(content,start,range.sourceEnd,max);
      let end=cut(content,cursor,points[Math.min(max,points.length-1)]!,range.sourceEnd);
      if(end<=cursor){start=cursor;const core=boundaries(content,cursor,range.sourceEnd,max);end=core[Math.min(max,core.length-1)]!;}
      let raw=content.slice(start,end);
      let input=mode==='hybrid'?embeddingText(raw,range.headingPath):raw;
      let tokens=mode==='hybrid'?await options.tokenizer!.count(input):0;
      // Shrink generated context first; if necessary split the source without dropping a codepoint.
      if(mode==='hybrid'&&tokens>inputBudget){input=embeddingText(raw,[]);tokens=await options.tokenizer!.count(input);}
      while(mode==='hybrid'&&tokens>inputBudget){
        options.signal?.throwIfAborted();
        const core=boundaries(content,cursor,end);
        if(core.length<=2)throw new Error('KB_MODEL_INPUT_TOO_LONG');
        end=core[Math.max(1,Math.floor((core.length-1)/2))]!;
        start=cursor;raw=content.slice(start,end);input=embeddingText(raw,[]);tokens=await options.tokenizer!.count(input);
      }
      if(raw.trim())chunks.push({ordinal:chunks.length,start,end,coreStart:cursor,coreEnd:end,
        sectionId:range.sectionId,headingPath:range.headingPath,content:raw,embeddingText:input,
        contentHash:digest(raw),inputHash:digest(input),charCount:Array.from(raw).length,tokenCount:tokens});
      cursor=end;
    }
  }
  const searchable=mode==='hybrid'?chunks.filter(chunk=>chunk.embeddingText.trim()):chunks;
  options.signal?.throwIfAborted();
  searchable.forEach((chunk,ordinal)=>{chunk.ordinal=ordinal;});
  return {chunks:searchable,...(structure?{structure}:{})};
}
