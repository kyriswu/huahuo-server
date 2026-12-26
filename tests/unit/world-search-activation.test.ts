import { expect, it, vi } from 'vitest';
import { activate, BodyFrequencies, StatisticsUnavailable } from '../../src/modules/external-world/search/activation.js';
import { planSearch } from '../../src/modules/external-world/search/policy.js';
import type { Verified } from '../../src/modules/external-world/search/ranking.js';
import { caller, work } from '../world-search-fixture.js';

const signal=new AbortController().signal;
const plan=planSearch(caller,{query:'root7 root7'});
async function seed(id:number,text:string,score=1):Promise<Verified> {
  const {head,chunks}=await work(id,'metadata9',text);
  return {head,hit:chunks[0]!,platform:'douyin',rank:id,
    evidence:{firstHop:0,rank:id,evidenceScore:score,text,origin:'platform',
      citation:{articleId:String(id),part:'body',start:50,end:50+text.length,hash:chunks[0]!.fragment_hash}}};
}
function index(df:Record<string,number>={}) {
  const countBody=vi.fn(async (t?:string)=>t===undefined?100:(df[t]??2));
  return {countBody,follow:vi.fn()};
}

it('scores local tf, unique shared question terms and normalized seed weight using the best sentence',async()=>{
  const port=index({root7:10});
  const text='😀。root7 root7 Ｘ７。x7。';
  const rows=[await seed(1,'x7。other7',1),await seed(2,text,0.5)];
  const picked=await activate(plan,rows,new Set(),new BodyFrequencies(port),signal);
  const idf=(df:number)=>Math.log1p((100-df+0.5)/(df+0.5));
  expect(picked[0]).toMatchObject({term:'x7',seedId:200,start:53,end:50+text.lastIndexOf('x7')});
  expect(picked[0]!.weight).toBeCloseTo(0.75*(1+Math.log(2))*idf(2)*(1+idf(10)),8);
  expect(picked.map(p=>p.term)).toEqual(['x7','other7']);
  expect(port.countBody).toHaveBeenCalledTimes(4);
});

it('keeps normalized longest phrases only and excludes question, history, title-only and absent terms',async()=>{
  const port=index({void7:0});
  const text='root7「双目 视觉」。X-7。123。old7。void7。';
  const freq=new BodyFrequencies(port);
  const result=await activate(plan,[await seed(1,text)],new Set(['old7']),freq,signal);
  expect(result.map(b=>b.term).sort()).toEqual(['x 7','双目 视觉'].sort());
  expect(port.countBody.mock.calls.map(([t])=>t)).toEqual(expect.arrayContaining(['void7','root7']));
  expect(port.countBody).toHaveBeenCalledTimes(5);
  expect(await activate(plan,[await seed(1,'root7 123')],new Set(),freq,signal)).toEqual([]);
  expect(await activate(plan,[await seed(1,'unused9',0)],new Set(),freq,signal)).toEqual([]);
  expect(port.countBody).toHaveBeenCalledTimes(5);
});

it('gives cross-body terms priority over singletons, interleaves seeds and caps candidates, terms and counts',async()=>{
  const port=index({rare1:1,rare2:1,rare3:1,rare4:1,link9:5});
  const rows=[await seed(1,'root7 rare1 rare2 rare3 rare4 rare5 rare6 rare7 rare8 rare9'),await seed(2,'link9',0.01)];
  const result=await activate(plan,rows,new Set(),new BodyFrequencies(port),signal);
  expect(result).toHaveLength(4);
  expect(result.some(r=>r.term==='link9')).toBe(true);
  expect(port.countBody).toHaveBeenCalledTimes(10);
});

it('caches within the request, issues at most four concurrent counts and rejects inconsistent counts',async()=>{
  const port=index();
  let peak=0,active=0;
  port.countBody.mockImplementation(async t=>{
    peak=Math.max(peak,++active);
    await Promise.resolve();
    active--;
    return t?2:100;
  });
  const freq=new BodyFrequencies(port);
  const keys=Array.from({length:24},(_,i)=>'term'+i);
  await freq.load(keys.slice(0,16),signal);
  await freq.load(keys,signal);
  expect(peak).toBe(4);
  expect(freq.calls).toBe(25);
  await expect(freq.load(['new'],signal)).rejects.toBeInstanceOf(StatisticsUnavailable);
  expect(port.countBody).toHaveBeenCalledTimes(25);
  for (const n of [101,-1,0.1,NaN]) {
    await expect(new BodyFrequencies(index({bad:n})).load(['bad'],signal)).rejects.toBeInstanceOf(StatisticsUnavailable);
  }
});
