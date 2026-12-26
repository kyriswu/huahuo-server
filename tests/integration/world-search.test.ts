import { randomInt } from 'node:crypto';
import { expect, it } from 'vitest';
import { ManticoreWorldStore } from '../../src/integrations/search-index/world.js';
import { ManticoreWorldRecall } from '../../src/integrations/search-index/world-recall.js';
import { planSearch } from '../../src/modules/external-world/search/policy.js';
import { caller, worldCorpus, work } from '../world-search-fixture.js';
import { buildChunks } from '../../src/modules/external-world/material.js';
import { WorldSearchService } from '../../src/modules/external-world/search/service.js';
import { buildApiServer } from '../../src/apps/api-server.js';
import { loadConfig } from '../../src/config/config.js';
import { dependencies, env } from '../helpers.js';

const url = process.env.TEST_MANTICORE_URL;
function connections() {
  if (!url || !/^http:\/\/127\.0\.0\.1:\d+$/u.test(url)) throw Error('TEST_MANTICORE_LOOPBACK_REQUIRED');
  const api = {url, token:process.env.TEST_MANTICORE_READER!};
  const reader = new ManticoreWorldStore(api);
  const writer = new ManticoreWorldStore({url, token:process.env.TEST_MANTICORE_WRITER!});
  return {reader, writer, recall:new ManticoreWorldRecall(api)};
}

async function insert(writer: ManticoreWorldStore, entries: Awaited<ReturnType<typeof work>>[]) {
  await writer.insertBlocks(entries.flatMap(row=>row.blocks));
  await writer.insertChunks(entries.flatMap(row=>row.chunks));
  for (const row of entries) await writer.replaceArticle(row.head);
}

it.skipIf(!url)('ranks production Chinese tokens, filters timestamps and enforces the API reader role', async () => {
  const {reader,writer,recall} = connections();
  const base = randomInt(2**38,2**39);
  const rows = await worldCorpus(base);
  await insert(writer,rows);
  await expect(reader.insertChunks([{...rows[0]!.chunks[0]!,id:base*100+98}])).rejects.toThrow();
  const signal = new AbortController().signal;
  const query = '网球 发球机';
  const plan = planSearch(caller,{query,publishedFromMs:1200,publishedBeforeMs:1800});
  const full = await recall.search(plan,40,signal);
  expect(full.hits.map(h=>h.chunkId)).toEqual([1,2,4].map(n=>(base+n)*100));
  expect(full.hasMore).toBe(false);
  const prefix = await recall.search(plan,1,signal);
  expect(prefix).toEqual({hits:full.hits.slice(0,1),hasMore:true});
  const limited = planSearch(caller,{query,platforms:['douyin'],publishedFromMs:1200,publishedBeforeMs:1500});
  expect((await recall.search(limited,40,signal)).hits.map(h=>h.chunkId)).toEqual([(base+1)*100]);
  const service = new WorldSearchService(reader,recall);
  const result = await service.search(caller,{query,publishedFromMs:1200,publishedBeforeMs:1800});
  expect(result.items.map(item=>item.articleId)).toEqual([1,2,4].map(n=>String(base+n)));
  for (const item of result.items) {
    const evidence = item.evidence[0]!;
    expect(await service.readCitation(caller,evidence.citation)).toEqual({...evidence.citation,text:evidence.text});
  }
});

it.skipIf(!url)('refills past inactive versions, then respects a withdrawn work even with live hits', async () => {
  const {reader,writer,recall} = connections();
  const key = randomInt(2**39,2**40);
  const query = 'prefixtest'+key;
  const row = await work(key,query,'当前可引用原文','xiaohongshu',0);
  const old = row.chunks[0]!;
  row.chunks = Array.from({length:45},(_,i)=>({...old,id:old.id+i,build_id:i+1}));
  row.head.active_build_id = 45;
  await insert(writer,[row]);
  const service = new WorldSearchService(reader,recall);
  const result = await service.search(caller,{query});
  expect(result).toMatchObject({status:'ok',items:[{articleId:String(key),publishedMs:null,
    evidence:[{rank:1,text:'当前可引用原文'}]}]});
  expect((await service.search(caller,{query,publishedFromMs:0})).status).toBe('empty');
  expect((await service.search(caller,{query,publishedBeforeMs:2000})).status).toBe('empty');
  await writer.insertWithdrawal(key,Date.now());
  expect((await service.search(caller,{query})).status).toBe('empty');
});

it.skipIf(!url)('gates R0 by workload and discards judgment if a work is withdrawn mid-call', async () => {
  const {writer} = connections();
  const base = randomInt(2**41,2**42);
  const query = 'evidence'+base;
  const rows = await Promise.all([work(base,query,'设备一'),work(base+1,query,'设备二')]);
  await insert(writer,rows);
  const config = loadConfig('api-server',{...env,WORLD_SEARCH_ENABLED:'true',WORLD_SAG2_ENABLED:'true',WORLD_SAG2_MAX_HOPS:'0',
    WORLD_SEARCH_MANTICORE_URL:url,WORLD_SEARCH_MANTICORE_TOKEN:process.env.TEST_MANTICORE_READER,
    TYPESAFE_API_KEY:'test-only',JEV_MODEL:'jev-1.16.0'});
  let allowJev = false, calls = 0;
  const app = await buildApiServer({
    config,dependencies:dependencies(),verifyWorldWorkload:async()=>({...caller,allowJev}),
    jevFetch:async (_url,init)=>{
      const body = JSON.parse(String(init?.body));
      expect(body.state.candidates.e01.text).toBe('设备二');
      if (++calls===2) await writer.insertWithdrawal(base+1,Date.now());
      return Response.json({model:body.model,usage:{input_tokens:200,output_tokens:18},
        answers:{e00:{type:'noul',noul:0.1},e01:{type:'noul',noul:0.9}}});
    },
  });
  const run = async () => {
    const res = await app.inject({method:'POST',url:'/internal/v1/world/search',
      headers:{'x-allow-jev':'true'},payload:{query,limit:1,strategy:'sag2'}});
    expect(res.statusCode).toBe(200);
    return res.json().data;
  };
  try {
    expect(await run()).toMatchObject({executedStrategy:'direct',stopReason:'disabled',items:[{articleId:String(base)}]});
    expect(calls).toBe(0);
    allowJev = true;
    expect(await run()).toMatchObject({executedStrategy:'sag2',scoringRounds:1,expansionRounds:0,
      items:[{articleId:String(base+1),evidence:[{rank:1,evidenceScore:0.9}]}]});
    const changed = await run();
    expect(changed).toMatchObject({stopReason:'index_changed',executedStrategy:'direct',
      items:[{articleId:String(base)}]});
    expect(changed.items[0].evidence[0]).not.toHaveProperty('evidenceScore');
    expect(calls).toBe(2);
  } finally { await app.close(); }
});

it.skipIf(!url)('joins three works over two independent required terms with frozen scope and full rejudgment', async () => {
  const {writer,recall,reader} = connections();
  const base=randomInt(2**42,2**43);
  const query='start'+base, bridge='model'+base, end='sensor'+base;
  const works=await Promise.all([
    work(base,query,query+' '+bridge),
    work(base+1,'设备',bridge+' '+end),
    work(base+2,'原理',end+' 成像','douyin',1300,[],'transcript'),
    work(base+3,'范围外',bridge+' '+end,'bilibili'),
    work(base+4,'已过期',bridge+' '+end,'douyin',1199),
    work(base+5,'边界',end+' '+bridge,'douyin',1400),
  ]);
  await insert(writer,works);
  const signal=new AbortController().signal;
  const payload={query,platforms:['douyin'],publishedFromMs:1200,publishedBeforeMs:1400,strategy:'sag2'};
  const plan=planSearch(caller,payload);
  expect(await recall.countBody(bridge+' '+end,signal)).toBe(3);
  expect((await recall.follow(plan,bridge+' '+end,[],12,signal)).hits.map(h=>h.chunkId)).toEqual([(base+1)*100]);
  const config=loadConfig('api-server',{...env,WORLD_SEARCH_ENABLED:'true',WORLD_SAG2_ENABLED:'true',
    WORLD_SAG2_MAX_HOPS:'2',WORLD_SEARCH_MANTICORE_URL:url,WORLD_SEARCH_MANTICORE_TOKEN:process.env.TEST_MANTICORE_READER,
    TYPESAFE_API_KEY:'test-only',JEV_MODEL:'jev-1.16.0'});
  const inputs:string[]=[];
  const app=await buildApiServer({
    config,dependencies:dependencies(),verifyWorldWorkload:async()=>({...caller,allowJev:true}),
    jevFetch:async (_url,init)=>{
      inputs.push(String(init?.body));
      const body=JSON.parse(inputs.at(-1)!);
      const answers=Object.fromEntries(Object.keys(body.questions).map((key,i)=>[key,
        {type:'noul',noul:[0.3,0.5,0.9][i]}]));
      return Response.json({model:body.model,usage:{input_tokens:200,output_tokens:18},answers});
    },
  });
  try {
    const res=await app.inject({method:'POST',url:'/internal/v1/world/search',payload});
    expect(res.statusCode).toBe(200);
    const result=res.json().data;
    expect(result).toMatchObject({status:'ok',stopReason:'hop_limit',scoringRounds:3,expansionRounds:2,
      items:[2,1,0].map(i=>({articleId:String(base+i),evidence:[{firstHop:i,rank:3-i}]}))});
    for (const {evidence:[e]} of result.items) {
      expect((await new WorldSearchService(reader,recall).readCitation(caller,e.citation)).text).toBe(e.text);
    }
    const states=inputs.map(raw=>JSON.parse(raw).state);
    expect(states.map(s=>Object.keys(s.candidates).length)).toEqual([1,2,3]);
    expect(states[0]).not.toHaveProperty('context');
    expect(states[1].context).toMatchObject([{key:'e00'},{key:'e01'}]);
    expect(states[1].context[0]).not.toHaveProperty('tentativeScore');
    expect(states[2].context).toMatchObject([{key:'e01',tentativeScore:0.5},{key:'e00',tentativeScore:0.3}]);
    expect(inputs.join('')).not.toMatch(/范围外|已过期|边界|articleId|sourceUrl|example.org/);
  } finally { await app.close(); }
});

it.skipIf(!url)('invalidates all dependent ranks across concurrent R2 requests when a hidden seed rotates',async()=>{
  const {writer}=connections();
  const base=randomInt(2**43,2**44);
  const query='start'+base,bridge='bridge'+base,last='end'+base;
  const middle=await work(base+1,'设备',bridge+' '+last);
  await insert(writer,await Promise.all([work(base,query,query+' '+bridge),middle,work(base+2,'结论',last)]));
  const next=await buildChunks(middle.head,middle.sources,2,(base+1)*100+10);
  await writer.insertChunks(next);
  const config=loadConfig('api-server',{...env,WORLD_SEARCH_ENABLED:'true',WORLD_SAG2_ENABLED:'true',
    WORLD_SAG2_MAX_HOPS:'2',WORLD_SEARCH_MANTICORE_URL:url,WORLD_SEARCH_MANTICORE_TOKEN:process.env.TEST_MANTICORE_READER,
    TYPESAFE_API_KEY:'test-only',JEV_MODEL:'jev-1.16.0'});
  let waiting=0;
  let release!:()=>void;
  const rotated=new Promise<void>(resolve=>{ release=resolve; });
  const app=await buildApiServer({config,dependencies:dependencies(),verifyWorldWorkload:async()=>({...caller,allowJev:true}),
    jevFetch:async (_url,init)=>{
      const body=JSON.parse(String(init?.body));
      const keys=Object.keys(body.questions);
      if (keys.length===3) {
        // Publish only once all five searches have sent the old build to the judge.
        if (++waiting===5) {
          await writer.replaceArticle({...middle.head,active_build_id:2});
          release();
        }
        await rotated;
      }
      return Response.json({model:body.model,usage:{input_tokens:70,output_tokens:12},
        answers:Object.fromEntries(keys.map(key=>[key,{type:'noul',noul:key==='e02'?1:0.1}]))});
    }});
  const request=async()=>{
    const res=await app.inject({method:'POST',url:'/internal/v1/world/search',payload:{query,strategy:'sag2',limit:1}});
    expect(res.statusCode).toBe(200);
    return res.json().data;
  };
  try {
    const results=await Promise.all(Array.from({length:5},request));
    expect(waiting).toBe(5);
    for (const result of results) {
      expect(result).toMatchObject({status:'partial',stopReason:'index_changed',executedStrategy:'direct',
        scoringRounds:0,expansionRounds:0,items:[{articleId:String(base)}]});
      expect(result.items[0].evidence[0]).not.toHaveProperty('evidenceScore');
    }
    expect(await request()).toMatchObject({scoringRounds:3,items:[{articleId:String(base+2)}]});
  } finally { release(); await app.close(); }
},15_000);

it.skipIf(!url)('serves a cross-block transcript through the internal API, reopens after rebuild and hides on withdrawal', async () => {
  const {writer} = connections();
  const key = randomInt(2**40,2**41);
  const query = 'citationtest'+key;
  const text = '甲'.repeat(4095)+'😀 '+query+' 落点。'+'乙'.repeat(1900);
  const row = await work(key,'训练视频',text,'bilibili',1801,[],'transcript');
  await insert(writer,[row]);
  const config = loadConfig('api-server',{...env,WORLD_SEARCH_ENABLED:'true',
    WORLD_SEARCH_MANTICORE_URL:url,WORLD_SEARCH_MANTICORE_TOKEN:process.env.TEST_MANTICORE_READER});
  const app = await buildApiServer({config,dependencies:dependencies(),verifyWorldWorkload:async()=>caller});
  const post = (path:string,payload:object)=>app.inject({method:'POST',url:'/internal/v1/world/'+path,payload});
  try {
    const result = await post('search',{query,platforms:['bilibili'],publishedFromMs:1801});
    expect(result.statusCode).toBe(200);
    const evidence = result.json().data.items[0].evidence[0];
    const {citation} = evidence;
    expect(citation.start).toBeLessThan(4096);
    expect(citation.end).toBeGreaterThan(4097);
    expect(evidence.origin).toBe('asr');
    expect(evidence.text).toContain('😀 '+query);
    expect(evidence.text).toBe(text.slice(citation.start,citation.end));
    const next = await buildChunks(row.head,row.sources,2,key*100+50);
    await writer.insertChunks(next);
    await writer.replaceArticle({...row.head,active_build_id:2});
    await writer.removeBuild(key,1);
    const reopened = await post('citations/read',citation);
    expect(reopened.json().data).toEqual({...citation,text:evidence.text});
    expect((await post('search',{query})).json().data.items[0].evidence[0].citation).toEqual(citation);
    await writer.insertWithdrawal(key,Date.now());
    expect((await post('search',{query})).json().data.items).toEqual([]);
    expect((await post('citations/read',citation)).statusCode).toBe(404);
  } finally { await app.close(); }
});
