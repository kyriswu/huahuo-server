import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type pg from 'pg';
import { expect, it, vi } from 'vitest';
import type { EmbeddingClient } from '../../src/integrations/embedding.js';
import type { HybridIndex } from '../../src/lib/search-index/types.js';
import { RagQueryService, type RagQueryDependencies } from '../../src/modules/rag/query-service.js';
import { config } from '../helpers.js';

function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}
function scope(userId = randomUUID()) { return { userId, sessionId: randomUUID(), traceId: randomUUID() }; }
function fixture(options: Partial<RagQueryDependencies>, indexOverrides: Partial<HybridIndex> = {}) {
  const sql=vi.fn(async (sql:string) => ({rows: [], rowCount: sql.includes('FROM user_sessions') ? 1 : 0}));
  const pool={connect:async()=>Object.assign(new EventEmitter(),{query:sql,release(){}})} as unknown as pg.Pool;
  const settings=config();
  const index:HybridIndex={kind:'hybrid',ensureReady:vi.fn(async()=>{}),upsert:async()=>{},deletePoints:async()=>{},close:async()=>{},
    search:async()=>[],searchKeyword:async()=>[],hybridSearch:async()=>[],...indexOverrides};
  return { service:new RagQueryService(pool,settings,{index:()=>index,...options}),sql,index,settings };
}

it('RAG budget: shares an overlapping embedding while each caller authenticates and can cancel independently',async()=>{
  const upstream=gate(),controller=new AbortController(),seen:AbortSignal[]=[];
  const embed=vi.fn<EmbeddingClient['embed']>(async(_texts,options)=>{
    if(options?.signal)seen.push(options.signal);
    await upstream.wait;
    return [Array<number>(1024).fill(1)];
  });
  const {service,sql,index}=fixture({embedding:{model:'fixture',dimensions:1024,embed}});
  const user=scope(),input={query:'shared query',mode:'dense'} as const;
  const requests=Array.from({length:32},(_,i)=>service.query(user,input,undefined,i===0?controller.signal:undefined).catch((error:unknown)=>error));
  try{
    await vi.waitFor(()=>expect(index.ensureReady).toHaveBeenCalledTimes(32));
    expect(embed).toHaveBeenCalledTimes(1);
    expect(sql.mock.calls.filter(([statement])=>statement.includes('FROM user_sessions'))).toHaveLength(32);
    controller.abort();
    await expect(requests[0]).resolves.toMatchObject({code:'RAG_SEARCH_UNAVAILABLE'});
    expect(seen[0]?.aborted).toBe(false);
    upstream.release();
    for(const result of await Promise.all(requests.slice(1)))expect(result).toMatchObject({results:[]});
    await service.query(user,input);
    expect(embed).toHaveBeenCalledTimes(2);
  }finally{upstream.release();await Promise.allSettled(requests);await service.close();}
});

it('RAG budget: keeps different accounts and runtime snapshots in separate embedding calls',async()=>{
  const upstream=gate();
  const embed=vi.fn<EmbeddingClient['embed']>(async()=>{await upstream.wait;return [Array<number>(1024).fill(1)];});
  const {service,settings}=fixture({embedding:{model:'fixture',dimensions:1024,embed}});
  const first=scope(),second=scope(),input={query:'same text',mode:'dense'} as const;
  const calls=[service.query(first,input)];
  try{
    await vi.waitFor(()=>expect(embed).toHaveBeenCalledTimes(1));
    calls.push(service.query(second,input));
    await vi.waitFor(()=>expect(embed).toHaveBeenCalledTimes(2));
    settings.runtimeRevision++;
    calls.push(service.query(first,input));
    await vi.waitFor(()=>expect(embed).toHaveBeenCalledTimes(3));
  }finally{upstream.release();await Promise.allSettled(calls);await service.close();}
});

it('RAG budget: a timed-out request holds its slot until the actual index call ends',async()=>{
  const blocked=gate(),started=gate();
  const searchKeyword=vi.fn<HybridIndex['searchKeyword']>(async()=>{started.release();await blocked.wait;return [];});
  const {service}=fixture({limits:{active:1,perUserActive:1,queued:0,deadlineMs:75}},{searchKeyword});
  const input={query:'hold slot',mode:'keyword'} as const;
  const first=service.query(scope(),input);
  try{
    await started.wait;
    const bounded=Promise.race([first.catch((error:unknown)=>error),new Promise(resolve=>setTimeout(()=>resolve('wait leaked'),250))]);
    await expect(bounded).resolves.toMatchObject({code:'RAG_SEARCH_UNAVAILABLE',statusCode:503});
    await expect(service.query(scope(),input)).rejects.toMatchObject({code:'RAG_SEARCH_UNAVAILABLE',statusCode:503});
    expect(searchKeyword).toHaveBeenCalledTimes(1);
    blocked.release();
    await vi.waitFor(async()=>expect(await service.query(scope(),input)).toMatchObject({results:[]}));
  }finally{blocked.release();await Promise.allSettled([first]);await service.close();}
});

it('RAG budget: a hot account cannot fill the query lane or leave cancelled queue entries behind',async()=>{
  const blocked=gate(),started=gate(),controller=new AbortController(),hot=scope();
  const searchKeyword=vi.fn<HybridIndex['searchKeyword']>(async term=>{
    if(term==='busy'){started.release();await blocked.wait;}
    return [];
  });
  const {service}=fixture({limits:{active:2,perUserActive:1,queued:1,perUserQueued:1,deadlineMs:2000}},{searchKeyword});
  const first=service.query(hot,{query:'busy',mode:'keyword'});
  try{
    await started.wait;
    const queued=service.query(hot,{query:'cancel me',mode:'keyword'},undefined,controller.signal).catch((error:unknown)=>error);
    await expect(service.query(hot,{query:'overflow',mode:'keyword'})).rejects.toMatchObject({code:'RAG_SEARCH_UNAVAILABLE'});
    await expect(service.query(scope(),{query:'quiet',mode:'keyword'})).resolves.toMatchObject({results:[]});
    controller.abort();
    await expect(queued).resolves.toMatchObject({code:'RAG_SEARCH_UNAVAILABLE'});
    const next=service.query(hot,{query:'queued after abort',mode:'keyword'});
    blocked.release();
    await expect(next).resolves.toMatchObject({results:[]});
    expect(searchKeyword.mock.calls.map(([query])=>query)).toEqual(['busy','quiet','queued after abort']);
  }finally{blocked.release();await Promise.allSettled([first]);await service.close();}
});

it('RAG budget: failure of one required branch cancels its sibling without releasing live work',async()=>{
  const slow=gate(),started=gate();
  let signal:AbortSignal|undefined;
  const {service}=fixture({limits:{active:1,queued:0},embedding:{model:'fixture',dimensions:1024,embed:async()=>[Array<number>(1024).fill(1)]}},
    {search:async(_vector,options)=>{signal=options.signal;started.release();await slow.wait;return [];},
      searchKeyword:async()=>{await started.wait;throw new Error('TEST_KEYWORD_UNAVAILABLE');}});
  try{
    await expect(service.query(scope(),{query:'both branches'})).rejects.toMatchObject({code:'RAG_SEARCH_UNAVAILABLE'});
    expect(signal?.aborted).toBe(true);
    await expect(service.query(scope(),{query:'no new work',mode:'keyword'})).rejects.toMatchObject({code:'RAG_SEARCH_UNAVAILABLE'});
  }finally{slow.release();await service.close();}
});

it('RAG budget: retains admission while the last embedding waiter detaches after a keyword failure',async()=>{
  const slow=gate(),started=gate();
  let embeddingSignal:AbortSignal|undefined;
  const embed:EmbeddingClient['embed']=async(_texts,options)=>{
    embeddingSignal=options?.signal;
    started.release();
    await slow.wait;
    return [Array<number>(1024).fill(1)];
  };
  const {service}=fixture({limits:{active:1,queued:0},embedding:{model:'fixture',dimensions:1024,embed}},{
    prepareKeywordSearch:async term=>{
      if(term==='both branches'){await started.wait;throw new Error('TEST_KEYWORD_PREPARE_UNAVAILABLE');}
      return async()=>[];
    },
  });
  const followup={query:'followup',mode:'keyword'} as const;
  try{
    await expect(service.query(scope(),{query:'both branches'})).rejects.toMatchObject({code:'RAG_SEARCH_UNAVAILABLE'});
    await vi.waitFor(()=>expect(embeddingSignal?.aborted).toBe(true));
    await expect(service.query(scope(),followup)).rejects.toMatchObject({code:'RAG_SEARCH_UNAVAILABLE'});
    slow.release();
    await vi.waitFor(async()=>expect(await service.query(scope(),followup)).toMatchObject({results:[]}));
  }finally{slow.release();await service.close();}
});
