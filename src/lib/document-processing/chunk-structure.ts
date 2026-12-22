import { type AssetKind } from '../../contracts/asset-kind.js';
import { kbImages, type KbImage } from '../kb-images.js';
import { markdownParser, sourceLineOffsets } from './structure.js';
import type { DocumentStructure, SectionRange } from './types.js';

export interface TableHeader {
  start: number;
  end: number;
  tableStart: number;
  tableEnd: number;
}

interface Block {
  start: number;
  end: number;
}

export interface ChunkRange extends SectionRange {
  headingStart?: number;
  headingEnd?: number;
  table?: TableHeader;
}

const nextContent = (source:string,at:number) => {
  while (at < source.length && /\s/u.test(source[at]!)) at++;
  return at;
};

export function imageNoteGroups(source: string, images: readonly KbImage[]): Array<{image:KbImage;start:number;end:number}> {
  // The image interpretation writer begins with the first photo, then places
  // each photo on its own line before its interpretation. Inline images in
  // arbitrary user Markdown cannot claim all the text which follows them.
  if (!images.length || source.slice(0,images[0]!.nodeStart).trim()) return [];
  for (const image of images) {
    const before = Math.max(source.lastIndexOf('\n',image.nodeStart-1),source.lastIndexOf('\r',image.nodeStart-1))+1;
    const after = source.slice(image.nodeEnd).search(/[\r\n]/u);
    if (source.slice(before,image.nodeStart).trim() ||
        source.slice(image.nodeEnd,after<0?source.length:image.nodeEnd+after).trim()) return [];
  }
  return images.map((image,index)=>({image,start:image.nodeStart,end:images[index+1]?.nodeStart??source.length}));
}

/** Identify real Markdown block boundaries without changing the original string. */
function markdownBlocks(source: string, assetKind?: AssetKind) {
  const lines = sourceLineOffsets(source);
  const at = (line:number)=>lines[line]??source.length;
  const tokens = markdownParser.parse(source.replace(/^\uFEFF/u,''),{});
  const tables: TableHeader[] = [];
  const boundaries: number[] = [];
  const headings = new Map<number,number>();
  const paragraphs: Array<Block & {text:string}> = [];
  for (const [i,token] of tokens.entries()) {
    if (!token.map || token.level !== 0) continue;
    const start = at(token.map[0]), end = at(token.map[1]);
    if (token.type === 'heading_open') headings.set(start,end);
    if (token.type === 'table_open') {
      // One Markdown header row and its delimiter row provide the column context.
      tables.push({start,end:at(token.map[0]+2),tableStart:start,tableEnd:end});
    }
    if (token.type === 'table_open' || token.type === 'fence' || token.type === 'code_block') {
      boundaries.push(start,nextContent(source,end));
    }
    if (token.type === 'paragraph_open') paragraphs.push({start,end,text:tokens[i+1]?.content??''});
  }
  // Keep explicit interview/Q&A pairs together. Unmarked neighboring prose is
  // left to LangChain's paragraph-first merge. A long pair still has the same cap.
  for (let i=0;i+1<paragraphs.length;i++) {
    const question=paragraphs[i]!, answer=paragraphs[i+1]!;
    if (source.slice(question.end,answer.start).trim()) continue;
    const explicit=/^\s*(?:问(?:题)?|Q\d*)[：:]/iu.test(question.text)
      && /^\s*(?:答(?:案)?|A\d*)[：:]/iu.test(answer.text);
    const interview=assetKind==='audio'
      && /^\s*[\p{L}\p{N}]{1,16}[：:]/u.test(question.text) && /[?？]\s*$/u.test(question.text)
      && /^\s*[\p{L}\p{N}]{1,16}[：:]/u.test(answer.text) && !/[?？]\s*$/u.test(answer.text);
    if (explicit || interview) {
      boundaries.push(question.start,nextContent(source,answer.end));
      i++;
    }
  }
  return {tables,boundaries,headings};
}

export function tableHeaders(source: string): TableHeader[] {
  return source.includes('|') ? markdownBlocks(source).tables : [];
}

/** Section ranges are non-overlapping already. Add only explicit block boundaries. */
export function chunkRanges(source:string,structure:DocumentStructure,format:'text'|'markdown',
  assetKind?:AssetKind,images:readonly KbImage[]=source.includes('<')?kbImages(source):[]):ChunkRange[] {
  const {tables,boundaries,headings} = format==='markdown' ? markdownBlocks(source,assetKind)
    : {tables:[],boundaries:[],headings:new Map<number,number>()};
  if (assetKind==='image') boundaries.push(...imageNoteGroups(source,images).map(group=>group.start));
  const cuts=new Set(boundaries);
  for (const range of structure.ranges) {
    cuts.add(range.sourceStart);
    cuts.add(range.sourceEnd);
  }
  const ordered=[...cuts].sort((a,b)=>a-b);
  const ranges:ChunkRange[]=[];
  let sectionIndex=0,tableIndex=0;
  for(let i=0;i+1<ordered.length;i++){
    const sourceStart=ordered[i]!,sourceEnd=ordered[i+1]!;
    while(structure.ranges[sectionIndex] && sourceStart>=structure.ranges[sectionIndex]!.sourceEnd) sectionIndex++;
    while(tables[tableIndex] && sourceStart>=tables[tableIndex]!.tableEnd) tableIndex++;
    const section=structure.ranges[sectionIndex], table=tables[tableIndex];
    if(!section || sourceEnd>section.sourceEnd || sourceStart===sourceEnd) continue;
    const headingEnd=headings.get(section.sourceStart);
    ranges.push({sourceStart,sourceEnd,sectionId:section.sectionId,headingPath:section.headingPath,
      ...(headingEnd===undefined?{}:{headingStart:section.sourceStart,headingEnd}),
      ...(table && sourceStart>=table.tableStart && sourceStart<table.tableEnd?{table}:{})});
  }
  return ranges;
}
