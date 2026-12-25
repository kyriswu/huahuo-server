import type { KbImage } from '../kb-images.js';
import { advanceCodePoints, characterCount } from './source-spans.js';

interface OmittedRange {start:number;end:number;replacement:string}

// Find the complete transport address before slicing so its tail is never
// searchable as an apparently unrelated string in the following chunk.
const url = /(?:https?:\/\/|asset:\/\/)[^\s<()>[\]"'，。！？；、]+|data:[^\s<>()"']+/giu;

export const indexContextMaxChars = 256;
export function limitedContext(text:string,max=indexContextMaxChars):string {
  return text.slice(0,advanceCodePoints(text,0,text.length,max)).trim();
}

function removeUrls(text:string):string {
  return text.replace(url,' ');
}

/** All replacements apply to temporary model/analyzer input, never source offsets. */
export function indexTextProjection(source:string,images:readonly KbImage[]) {
  const spans:OmittedRange[]=images.flatMap(image=>[
    {start:image.nodeStart,end:image.contentStart,replacement:limitedContext(removeUrls(image.alt),128)},
    ...(image.contentEnd<image.nodeEnd?[{start:image.contentEnd,end:image.nodeEnd,replacement:''}]:[]),
  ]);
  const tags=spans.slice().sort((a,b)=>a.start-b.start);
  let tagIndex=0;
  for (const match of source.matchAll(url)) {
    const start=match.index,end=start+match[0].length;
    while(tags[tagIndex] && tags[tagIndex]!.end<=start) tagIndex++;
    // A KBIMAGE tag is already omitted as a complete unit, including its attributes.
    if (tags[tagIndex] && start>=tags[tagIndex]!.start && end<=tags[tagIndex]!.end) continue;
    spans.push({start,end,replacement:''});
  }
  spans.sort((a,b)=>a.start-b.start || b.end-a.end);
  const omitted:OmittedRange[]=[];
  for(const span of spans){
    const previous=omitted.at(-1);
    if (previous && span.start<previous.end) previous.end=Math.max(previous.end,span.end);
    else omitted.push({...span});
  }
  return (start:number,end:number)=>{
    let left=0,right=omitted.length;
    while(left<right){
      const mid=(left+right)>>>1;
      if(omitted[mid]!.end<=start)left=mid+1;
      else right=mid;
    }
    const result:string[]=[];
    let cursor=start;
    for(let i=left;i<omitted.length;i++){
      const span=omitted[i]!;
      if(span.start>=end)break;
      result.push(source.slice(cursor,Math.max(cursor,span.start)));
      result.push(span.start>=start && span.replacement?' '+span.replacement+' ':' ');
      cursor=Math.min(end,span.end);
    }
    result.push(source.slice(cursor,end));
    return result.join('').trim();
  };
}

export function meaningfulIndexText(text:string):boolean {
  return /[\p{L}\p{N}\p{S}]/u.test(text);
}

export function indexContext(headings:readonly string[],tableHeader?:string):{headings:string;table:string} {
  const heading=removeUrls(headings.join(' > '));
  const table=limitedContext(tableHeader??'',indexContextMaxChars);
  return {headings:limitedContext(heading,Math.max(0,indexContextMaxChars-characterCount(table))),table};
}
