import { expect,it } from 'vitest';
import { concurrent,coverage,percentile,readCases,schedule,benchmark,summarize } from '../../scripts/world-search-eval.js';

const part='body' as const;
const a={articleId:'13',part,start:4,end:29};
const b={...a,articleId:'42'};
const q={id:7,input:{query:'X7'},facts:[[a],[b]]};

it('counts a complete set of facts, accepting alternate spans but rejecting wrong parts and partial overlap',()=>{
  expect(coverage(q.facts,[b,b,{...a,start:5},{...a,part:'transcript'}])).toEqual({positions:[0,1],complete:false,found:1});
  expect(coverage([[a,b],[a]],[b,{...a,start:0}])).toEqual({positions:[1,2],complete:true,found:2});
  expect(coverage([],[])).toBeNull();
});

it('rejects invalid evaluation manifests before network I/O',async()=>{
  expect(readCases([q])).toEqual([q]);
  for (const bad of [[q,q],[{...q,facts:[[]]}],[{...q,facts:[[{...a,start:29}]]}],
    [{...q,input:{query:'a',strategy:'sag2'}}],[{...q,input:{query:'  '}}]]) {
    expect(()=>readCases(bad)).toThrow();
  }
  await expect(benchmark([q],['B'],1,true,{url:'http://127.0.0.1:1',token:'x'})).rejects.toThrow('EXPLICIT_TEST');
  await expect(benchmark([q],['A'],1,true,{url:'https://example.org',token:'x'})).rejects.toThrow('LOCAL_READER');
});

it('uses nearest-rank quantiles and balances the paired order without mixing load-test variants',()=>{
  expect(percentile([7,2,8,3],0.5)).toBe(3);
  expect(percentile([7,2,8,3],0.95)).toBe(8);
  expect(percentile([],0.95)).toBeNull();
  const cases=[q,{...q,id:8}];
  expect(schedule(cases,['A','C'],true)[0]!.map(j=>j.variant)).toEqual(['A','C','C','A']);
  expect(schedule(cases,['A','C'],false).map(group=>group.map(j=>j.variant))).toEqual([['A','A'],['C','C']]);
});

it('keeps a bounded closed loop and preserves input order',async()=>{
  let busy=0,peak=0;
  const ids=Array.from({length:17},(_,i)=>i);
  const result=await concurrent(ids,5,async i=>{
    peak=Math.max(peak,++busy);
    await Promise.resolve();
    busy--;
    return i;
  });
  expect(result).toEqual(ids);
  expect(peak).toBe(5);
  await expect(concurrent(ids,0,async i=>i)).rejects.toThrow();
});

it('keeps failures in the denominator and separates unknown usage from known input tokens',()=>{
  const row={ms:100,status:'ok',calls:1,inputTokens:230,unknown:0,top10:coverage(q.facts,[a,b])};
  const summary=summarize([row,{...row,top10:null,status:'partial'},
    {...row,ms:1200,status:'error',inputTokens:0,unknown:1,top10:coverage(q.facts,[])}],1500);
  expect(summary).toMatchObject({requests:3,rate:2,answerable:2,covered:1,calls:3,inputTokens:460,
    unknown:1,errors:1,partial:1,p50:100,p95:1200});
});
