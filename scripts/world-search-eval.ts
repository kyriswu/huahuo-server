// Offline, read-only evaluation. No application config, SQL pool or live route is loaded.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Type, type Static } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { createJevClient } from '../src/lib/jev/index.js';
import { ManticoreWorldStore } from '../src/integrations/search-index/world.js';
import { ManticoreWorldRecall } from '../src/integrations/search-index/world-recall.js';
import type { WorldExpansionPort, WorldRecallPort } from '../src/lib/search-index/world-recall.js';
import { platforms } from '../src/modules/collection-config/plan.js';
import { worldSearchBody } from '../src/modules/external-world/search/contracts.js';
import { planSearch } from '../src/modules/external-world/search/policy.js';
import { WorldSearchService } from '../src/modules/external-world/search/service.js';
import type { EvidenceJudge } from '../src/modules/external-world/search/decision.js';

const nonnegative=Type.Integer({minimum:0,maximum:Number.MAX_SAFE_INTEGER});
const span=Type.Object({
  articleId:Type.String({pattern:'^[1-9][0-9]{0,15}$'}),
  part:Type.Union([Type.Literal('body'),Type.Literal('subtitle'),Type.Literal('transcript')]),
  start:nonnegative,end:nonnegative,
},{additionalProperties:false});
const testCase=Type.Object({
  id:Type.Integer({minimum:1}),input:Type.Omit(worldSearchBody,['strategy','limit']),
  facts:Type.Array(Type.Array(span,{minItems:1})),
},{additionalProperties:false});
const suite=Type.Array(testCase,{minItems:1,maxItems:2000});
type Case=Static<typeof testCase>;
type Location=Omit<Static<typeof span>,'part'> & {part:string};
type Variant='A'|'B'|'C'|'D';
const hops={A:0,B:0,C:1,D:2} as const;
const principal={workload:'offline-world-eval',platforms,allowJev:true};

export function readCases(value:unknown) {
  assert(Value.Check(suite,value),'INVALID_EVAL_SUITE');
  assert.equal(new Set(value.map(q=>q.id)).size,value.length,'DUPLICATE_CASE');
  for (const q of value) {
    planSearch(principal,q.input);
    for (const fact of q.facts) for (const loc of fact) assert(loc.start<loc.end,'EMPTY_GOLD_SPAN');
  }
  return value;
}

// Each fact may have several acceptable passages. A hit must contain the whole reference interval.
export function coverage(facts:Case['facts'],rows:Location[]) {
  if (!facts.length) return null;
  const positions=facts.map(alternatives=>rows.findIndex(row=>alternatives.some(a=>
    row.articleId===a.articleId && row.part===a.part && row.start<=a.start && row.end>=a.end))+1);
  return {positions,complete:positions.every(p=>p>0),found:positions.filter(Boolean).length};
}

export function percentile(ms:number[],p:number) {
  assert(p>0 && p<=1);
  return ms.length ? [...ms].sort((a,b)=>a-b)[Math.ceil(p*ms.length)-1]! : null;
}

export async function concurrent<T,R>(cases:readonly T[],clients:number,run:(q:T)=>Promise<R>) {
  assert(Number.isInteger(clients) && clients>0 && clients<=32);
  const results:R[]=[];
  let cursor=0;
  await Promise.all(Array.from({length:Math.min(clients,cases.length)},async()=>{
    while (cursor<cases.length) {
      const i=cursor++;
      results[i]=await run(cases[i]!);
    }
  }));
  return results;
}

type Job={variant:Variant; q:Case};
export function schedule(cases:Case[],variants:Variant[],paired:boolean) {
  if (!paired) return variants.map(variant=>cases.map(q=>({q,variant})));
  // Rotate first position across cases; each request still starts from a fresh R0.
  return [cases.flatMap((q,i)=>variants.map((_,j)=>({q,variant:variants[(i+j)%variants.length]!})))];
}

export function summarize(rows:{ms:number;status:string;calls:number;inputTokens:number;unknown:number;
  top10:ReturnType<typeof coverage>}[],elapsed:number) {
  const times=rows.map(r=>r.ms);
  const count=(status:string)=>rows.filter(r=>r.status===status).length;
  return {requests:rows.length,elapsed,rate:1000*rows.length/elapsed,
    meanMs:times.reduce((a,b)=>a+b,0)/times.length,p50:percentile(times,0.5),p95:percentile(times,0.95),
    partial:count('partial'),degraded:count('degraded'),errors:count('error'),
    answerable:rows.filter(r=>r.top10!==null).length,covered:rows.filter(r=>r.top10?.complete).length,
    calls:rows.reduce((sum,r)=>sum+r.calls,0),inputTokens:rows.reduce((sum,r)=>sum+r.inputTokens,0),
    unknown:rows.reduce((sum,r)=>sum+r.unknown,0)};
}

function runner(reader:ManticoreWorldStore,port:ManticoreWorldRecall,judge?:EvidenceJudge) {
  return async ({variant,q}:Job)=>{
    let initial:number[]=[];
    const routes=new Map<string,number[]>();
    const recall:WorldRecallPort={search:async(...args)=>{
      const page=await port.search(...args);
      initial=page.hits.map(h=>h.chunkId);
      return page;
    }};
    const index:WorldExpansionPort={
      countBody:(...args)=>port.countBody(...args),
      follow:async(...args)=>{
        const page=await port.follow(...args);
        routes.set(args[1],page.hits.map(h=>h.chunkId));
        return page;
      },
    };
    const stats:Record<string,unknown>={};
    const capture=(fields:unknown)=>{Object.assign(stats,fields)};
    let calls=0,inputTokens=0,outputTokens=0,known=0;
    const tracked:EvidenceJudge|undefined=judge && {
      maxQuestions:judge.maxQuestions,
      async evaluateService(...args) {
        calls++;
        const response=await judge.evaluateService(...args);
        inputTokens+=response.usage.inputTokens;
        outputTokens+=response.usage.outputTokens;
        known++;
        return response;
      },
    };
    const service=new WorldSearchService(reader,recall,{info:capture,warn:capture},tracked,{index,maxHops:hops[variant]});
    const start=performance.now();
    try {
      const result=await service.search(principal,{...q.input,limit:10,strategy:variant==='A'?'direct':'sag2'});
      const ms=performance.now()-start;
      const hits=result.items.flatMap(w=>w.evidence).sort((a,b)=>a.rank-b.rank);
      return {q,variant,ms,initial,routes,stats,hits,status:result.status,reason:result.stopReason,
        calls,inputTokens,outputTokens,unknown:calls-known};
    } catch (error) {
      const code=error instanceof Error && 'code' in error ? String(error.code):'ERROR';
      return {q,variant,ms:performance.now()-start,initial,routes,stats,hits:[],status:'error',reason:code,
        calls,inputTokens,outputTokens,unknown:calls-known};
    }
  };
}

async function audit(reader:ManticoreWorldStore,port:ManticoreWorldRecall,results:Awaited<ReturnType<ReturnType<typeof runner>>>[]) {
  // Audit after the load interval. Avoid letting verification traffic alter measured concurrency.
  const check=new WorldSearchService(reader,port);
  const ids=[...new Set(results.flatMap(r=>r.initial.concat(...r.routes.values())))];
  const chunks=await reader.readChunks(ids);
  const byId=new Map(chunks.map(c=>[c.id,{articleId:String(c.article_id),part:c.part,start:c.start_utf16,end:c.end_utf16}]));
  const resolve=(keys:number[])=>keys.map(id=>{
    const row=byId.get(id);
    assert(row,'EVAL_INDEX_CHANGED');
    return row;
  });
  return concurrent(results,4,async r=>{
    const allowed=planSearch(principal,r.q.input).platforms;
    for (const h of r.hits) {
      const back=await check.readCitation({...principal,platforms:allowed},h.citation);
      assert(back.text===h.text,'CITATION_MISMATCH');
    }
    const {facts,id}=r.q;
    const rank=r.hits.map(h=>h.citation);
    const raw=resolve(r.initial);
    const extended=[...r.routes.values()].flatMap(resolve);
    return {
      id,variant:r.variant,status:r.status,reason:r.reason,ms:+r.ms.toFixed(2),
      calls:r.calls,inputTokens:r.inputTokens,outputTokens:r.outputTokens,unknown:r.unknown,stats:r.stats,
      raw:coverage(facts,raw),expanded:coverage(facts,extended),top3:coverage(facts,rank.slice(0,3)),
      routes:r.routes.size,routeCoverage:[...r.routes.values()].map(keys=>coverage(facts,resolve(keys))?.positions),
      top10:coverage(facts,rank.slice(0,10)),rawSize:raw.length,checked:rank.length,
      firstHop:r.hits.map(h=>h.firstHop),scores:r.hits.map(h=>h.evidenceScore??null),
    };
  });
}

export async function benchmark(cases:Case[],variants:Variant[],clients:number,paired:boolean,connection:{url:string;token:string},
  apiKey?:string) {
  assert(/^http:\/\/127\.0\.0\.1:\d+$/u.test(connection.url) && connection.token,'LOCAL_READER_REQUIRED');
  assert(variants.length && new Set(variants).size===variants.length &&
    variants.every(v=>Object.hasOwn(hops,v)),'INVALID_VARIANTS');
  assert(variants.every(v=>v==='A') || apiKey,'EXPLICIT_TEST_JEV_REQUIRED');
  const reader=new ManticoreWorldStore(connection);
  const port=new ManticoreWorldRecall(connection);
  const client=apiKey && createJevClient({provider:'typesafe',apiKey,model:'jev-1.16.0',timeoutMs:8000});
  const judge:EvidenceJudge|undefined=client ? {maxQuestions:client.maxQuestions,
    evaluateService:(_name,input,opts)=>client.evaluate(input,opts)} : undefined;
  const run=runner(reader,port,judge);
  for (const jobs of schedule(cases,variants,paired)) {
    const start=performance.now();
    const result=await concurrent(jobs,clients,run);
    const elapsed=performance.now()-start;
    const rows=await audit(reader,port,result);
    const byVariant=Object.fromEntries(variants.flatMap(v=>{
      const group=rows.filter(r=>r.variant===v);
      return group.length ? [[v,summarize(group,elapsed)]] : [];
    }));
    console.log(JSON.stringify({clients,...summarize(rows,elapsed),byVariant,rows}));
    if (rows.some(r=>r.status==='error'||r.unknown>0||r.status==='degraded')) process.exitCode=1;
  }
}

if (import.meta.main) {
  const [file,groups='A',clients='1',order='separate']=process.argv.slice(2);
  assert(file && ['separate','paired'].includes(order));
  await benchmark(readCases(JSON.parse(readFileSync(file,'utf8'))),groups.split('') as Variant[],Number(clients),
    order==='paired',{url:process.env.TEST_MANTICORE_URL??'',token:process.env.TEST_MANTICORE_READER??''},
    process.env.WORLD_EVAL_TEST_JEV_KEY);
}
