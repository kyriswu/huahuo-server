import { expect, it, vi } from 'vitest';
import type { WorldArticle } from '../../src/integrations/search-index/world.js';
import { SearchIndexError } from '../../src/lib/search-index/types.js';
import { createJevClient, JevError } from '../../src/lib/jev/index.js';
import { DomainError } from '../../src/lib/domain-error.js';
import { JevService } from '../../src/modules/jev/service.js';
import { readWorldFragment } from '../../src/modules/external-world/read.js';
import { WorldSearchService } from '../../src/modules/external-world/search/service.js';
import { caller, work, worldCorpus } from '../world-search-fixture.js';
import { withApplicationMetrics, type TaskMetrics } from '../../src/plugins/metrics.js';

async function fixture(rows?: Awaited<ReturnType<typeof work>>[]) {
  rows ??= await worldCorpus(0);
  const heads:WorldArticle[] = rows.map(r=>r.head);
  const chunks = rows.flatMap(r=>r.chunks);
  const blocks = rows.flatMap(r=>r.blocks);
  const reader = {
    readArticles:vi.fn(async (keys:readonly number[])=>heads.filter(h=>keys.includes(h.id))),
    readBlocks:vi.fn(async (keys:readonly number[])=>blocks.filter(b=>keys.includes(b.id))),
    readChunks:vi.fn(async (keys:readonly number[])=>chunks.filter(c=>keys.includes(c.id))),
  };
  const hits = chunks.map(({id},i)=>({chunkId:id,rank:i+1,weight:1000-i}));
  const recall = {search:vi.fn(async (_plan:unknown, window:number) =>
    ({hits:hits.slice(0,window),hasMore:hits.length>window}))};
  const service = new WorldSearchService(reader,recall);
  const withdraw = (id:number) => heads.push({...heads.find(h=>h.article_id===id)!,
    id:id*2+1,record_kind:'withdrawn',withdrawn_ms:100});
  return {service,reader,recall,heads,chunks,blocks,withdraw};
}

it('issues batched reads in rank order and returns only the agreed fields', async () => {
  const {service,reader,heads,blocks} = await fixture();
  heads.reverse();
  blocks.reverse();
  const result = await service.search(caller,{query:'网球',limit:3});
  expect(result).toMatchObject({status:'ok',stopReason:'direct',scoringRounds:0,expansionRounds:0});
  expect(result.items.map(i=>i.articleId)).toEqual(['1','2','3']);
  expect(reader.readChunks).toHaveBeenCalledTimes(1);
  expect(reader.readArticles).toHaveBeenCalledTimes(2);
  expect(reader.readBlocks).toHaveBeenCalledTimes(1);
  expect(reader.readBlocks.mock.calls[0]![0]).toEqual([100,200,300]);
  expect(JSON.stringify(result)).not.toMatch(/build_id|chunkId|input_hash|body_terms|raw_text/);
  const evidence = result.items[0]!.evidence[0]!;
  expect({...evidence.citation,text:evidence.text}).toEqual(await readWorldFragment(reader,100));
  expect(await service.readCitation(caller,evidence.citation)).toEqual({...evidence.citation,text:evidence.text});
});

it('enforces platform intersection before searching and on citation reads', async () => {
  const {service,reader,recall} = await fixture();
  const limited = {...caller,platforms:['bilibili'] as const};
  expect((await service.search(limited,{query:'x7',platforms:['douyin']})).status).toBe('empty');
  expect(recall.search).not.toHaveBeenCalled();
  const result = await service.search(caller,{query:'x7'});
  const {citation} = result.items[0]!.evidence[0]!;
  reader.readBlocks.mockClear();
  await expect(service.readCitation(limited,citation)).rejects.toMatchObject({statusCode:404});
  expect(reader.readBlocks).not.toHaveBeenCalled();
  await expect(service.readCitation(caller,{...citation,hash:'f'.repeat(64)})).rejects.toMatchObject({statusCode:404});
  const scoped = await service.search(limited,{query:'x7',publishedFromMs:1300,publishedBeforeMs:1400});
  expect(scoped.items.map(i=>i.articleId)).toEqual(['2']);
});

it('skips pending, withdrawn, nonpublic, mismatched and unsupported builds before taking evidence', async () => {
  const {service,reader,heads,withdraw,chunks} = await fixture();
  heads[0]!.active_build_id=0;
  heads[1]!.access_mode='private';
  heads[2]!.index_spec='incompatible';
  heads[3]!.active_build_id=2;
  chunks[4]!.published_ms=999;
  withdraw(6);
  expect(await service.search(caller,{query:'x7'})).toMatchObject({status:'partial',stopReason:'index_changed',items:[]});
  expect(reader.readBlocks).not.toHaveBeenCalled();
});

it('uses only unseen IDs in the enlarged prefix and reports saturation honestly', async () => {
  const rows = await Promise.all(Array.from({length:81},(_,i)=>work(i+1,'x7','正文')));
  const {service,heads,reader,recall}=await fixture(rows);
  for (const head of heads.slice(0,79)) head.active_build_id=2;
  const result = await service.search(caller,{query:'x7'});
  expect(result).toMatchObject({status:'partial',stopReason:'window_limit',items:[{articleId:'80'}]});
  expect(recall.search.mock.calls.map(call=>call[1])).toEqual([40,80]);
  expect(reader.readChunks.mock.calls.map(([ids])=>ids.length)).toEqual([40,40]);
  expect(reader.readBlocks.mock.calls[0]![0]).toEqual([8000]);
  heads[79]!.active_build_id=0;
  expect(await service.search(caller,{query:'x7'})).toMatchObject({status:'partial',items:[]});
});

it('reserves room for distinct works, stops after a full pool and never reads out-of-scope blocks', async () => {
  const rows = await Promise.all(Array.from({length:24},(_,i)=>work(i+1,'x7','原'.repeat(2000)+'续'.repeat(120))));
  const {service,reader,recall} = await fixture(rows);
  const result = await service.search(caller,{query:'x7',limit:10});
  expect(result.status).toBe('ok');
  expect(result.items.map(item=>item.articleId)).toEqual(rows.slice(0,10).map(row=>String(row.head.article_id)));
  expect(result.items.flatMap(item=>item.evidence.map(e=>e.rank))).toEqual(Array.from({length:16},(_,i)=>i+1));
  expect(recall.search).toHaveBeenCalledTimes(1);
  expect(reader.readBlocks.mock.calls[0]![0]).toHaveLength(10);
});

it('does not mask a failed final directory check with earlier verified hits', async () => {
  const {service,reader,heads} = await fixture();
  reader.readArticles.mockResolvedValueOnce(heads).mockRejectedValueOnce(new SearchIndexError('WORLD_STORE_UNAVAILABLE',true));
  await expect(service.search(caller,{query:'x7'})).rejects.toMatchObject({code:'WORLD_SEARCH_UNAVAILABLE'});
  expect(reader.readBlocks).toHaveBeenCalledTimes(1);
});

it('uses a source block once, drops redundant spans and preserves cross-block UTF-16 quotes', async () => {
  const row = await work(1,'x7','甲'.repeat(4095)+'😀落点'+'乙'.repeat(2200),'douyin',0,[],'transcript');
  const cross = row.chunks.find(c=>c.last_block_id!==c.first_block_id)!;
  row.chunks=[cross,{...cross,id:199},row.chunks[1]!,row.chunks[0]!];
  const {service,reader}=await fixture([row]);
  const result = await service.search(caller,{query:'x7'});
  const item = result.items[0]!;
  expect(item.publishedMs).toBeNull();
  expect(item.evidence).toHaveLength(2);
  expect(item.evidence.map(e=>e.rank)).toEqual([1,2]);
  expect(item.evidence[0]!.text).toContain('😀落点');
  expect(item.evidence[0]!.origin).toBe('asr');
  expect(reader.readBlocks.mock.calls[0]![0]).toEqual([100,101]);
  const single = await readWorldFragment(reader,cross.id);
  expect({...item.evidence[0]!.citation,text:item.evidence[0]!.text}).toEqual(single);
  expect((await service.search(caller,{query:'x7',publishedFromMs:0})).items).toEqual([]);
});

it.each(['withdraw','rotate','private','change','identity','url','manifest'])('fails closed during source I/O on %s', async action => {
  const {service,reader,heads,withdraw,blocks}=await fixture([await work(1,'x7','目标文字')]);
  reader.readBlocks.mockImplementationOnce(async () => {
    if (action==='withdraw') withdraw(1);
    if (action==='rotate') heads[0]={...heads[0]!,active_build_id:2};
    if (action==='private') heads[0]={...heads[0]!,access_mode:'private'};
    if (action==='change') heads[0]={...heads[0]!,input_hash:'f'.repeat(64)};
    if (action==='identity') heads[0]={...heads[0]!,platform_item_id:'other'};
    if (action==='url') heads[0]={...heads[0]!,source_url:'https://example.org/other'};
    if (action==='manifest') heads[0]={...heads[0]!,parts_json:'[]'};
    return blocks;
  });
  expect(await service.search(caller,{query:'x7'})).toMatchObject({status:'partial',stopReason:'index_changed',items:[]});
});

it('enforces the code point budget even when a source block has a valid digest', async () => {
  const valid = await fixture([await work(1,'x7','😀'.repeat(2000))]);
  // Exercise the reader's full 2,000-code-point ceiling independently of the core size.
  valid.chunks[0]!.end_utf16=valid.blocks[0]!.end_utf16;
  valid.chunks[0]!.fragment_hash=valid.blocks[0]!.block_hash;
  expect((await valid.service.search(caller,{query:'x7'})).items[0]!.evidence[0]!.text).toHaveLength(4000);
  const {service,chunks,blocks}=await fixture([await work(1,'x7','甲'.repeat(2001))]);
  chunks[0]!.end_utf16=blocks[0]!.end_utf16;
  chunks[0]!.fragment_hash=blocks[0]!.block_hash;
  await expect(service.search(caller,{query:'x7'})).rejects.toMatchObject({statusCode:502,code:'WORLD_INTEGRITY_MISMATCH'});
});

it.each(['fragment','manifest','block','missing'])('never treats corrupt %s as an empty result', async kind => {
  const {service,heads,blocks,chunks}=await fixture([await work(1,'x7','正文')]);
  if (kind==='fragment') chunks[0]!.fragment_hash='0'.repeat(64);
  if (kind==='manifest') heads[0]!.parts_json='invalid';
  if (kind==='block') blocks[0]!.raw_text='伪造';
  if (kind==='missing') blocks.pop();
  await expect(service.search(caller,{query:'x7'})).rejects.toMatchObject({statusCode:502,code:'WORLD_INTEGRITY_MISMATCH'});
});

it('aborts ongoing work and distinguishes timeout, cancellation and unavailable storage', async () => {
  const {service,recall,reader} = await fixture();
  const controller = new AbortController();
  recall.search.mockImplementationOnce(()=>new Promise(()=>{}));
  const pending = service.search(caller,{query:'x7'},controller.signal);
  controller.abort();
  await expect(pending).rejects.toMatchObject({statusCode:499});
  expect(reader.readChunks).not.toHaveBeenCalled();
  recall.search.mockRejectedValueOnce(new SearchIndexError('WORLD_STORE_UNAVAILABLE',true));
  await expect(service.search(caller,{query:'x7'})).rejects.toMatchObject({statusCode:503});
  const timeout = vi.spyOn(AbortSignal,'timeout').mockReturnValueOnce(AbortSignal.abort());
  try {
    await expect(service.search(caller,{query:'x7'})).rejects.toMatchObject({statusCode:504});
  } finally { timeout.mockRestore(); }
});

const authorized = {...caller,allowJev:true};
const input = {query:'训练营的设备型号是什么',strategy:'sag2',limit:2} as const;
async function judging(count=16,provider:'jevmodel'|'typesafe'='jevmodel') {
  const f = await fixture(await Promise.all(Array.from({length:count},(_,i)=>work(i+1,'标题'+i,'设备样本'+i))));
  const config = {model:'jev-1.16.0',timeoutMs:10000};
  const fetchImpl = vi.fn(async (_url:unknown, init?:RequestInit)=>{
    const body = JSON.parse(String(init?.body));
    const answers = Object.fromEntries(Object.keys(body.questions).map(key=>
      [key,{type:'noul',noul:key==='e09'?0.9:key==='e03'?0.8:0.1}]));
    return Response.json({model:config.model,answers,usage:{input_tokens:913,output_tokens:89}});
  });
  const client = createJevClient(provider==='jevmodel' ? {...config,provider,apiKeys:['test']} :
    {...config,provider,apiKey:'test'}, {fetchImpl});
  const judge = new JevService({} as never,client);
  const log = {info:vi.fn(),warn:vi.fn()};
  const search = new WorldSearchService(f.reader,f.recall,log,judge);
  return {...f,search,judge,log,fetchImpl};
}

it.each(['jevmodel','typesafe'] as const)('uses a full R0 pool before grouping, with provider capacity %s',async provider=>{
  const {search,fetchImpl,reader,log} = await judging(16,provider);
  const result = await search.search(authorized,input);
  expect(result).toMatchObject({requestedStrategy:'sag2',executedStrategy:'sag2',status:'ok',
    stopReason:'reranked',scoringRounds:1,expansionRounds:0});
  expect(result.items.map(item=>item.articleId)).toEqual(['10','4']);
  expect(result.items[0]!.evidence[0]).toMatchObject({rank:1,evidenceScore:0.9,text:'设备样本9',firstHop:0});
  expect(reader.readArticles).toHaveBeenCalledTimes(3);
  const sizes = fetchImpl.mock.calls.map(([,init])=>{
    const body=JSON.parse(String(init?.body));
    expect(body.state.originalQuestion).toBe(input.query);
    expect(Object.keys(body.state.candidates)).toEqual(Object.keys(body.questions));
    expect(Object.keys(body.state)).toEqual(['originalQuestion','candidates']);
    expect(String(init?.body)).not.toMatch(/articleId|test-reader|sourceUrl|example.org|fragment_hash/);
    for (const v of Object.values(body.questions)) expect(v).toMatchObject({type:'noul'});
    return Object.keys(body.questions).length;
  });
  expect(sizes).toEqual(provider==='jevmodel'?[8,8]:[16]);
  expect(log.info.mock.calls[0]![0]).toMatchObject({judgments:16,batches:sizes.length,unknownUsage:0,
    inputTokens:913*sizes.length,outputTokens:89*sizes.length});
  expect(JSON.stringify(log.info.mock.calls)).not.toMatch(/训练营|设备样本|标题/);
});

it('keeps lexical order on equal scores, requires an explicit grant and skips empty pools',async()=>{
  const {search,service,fetchImpl} = await judging(3);
  const denied = await search.search(caller,input);
  expect(denied).toMatchObject({status:'degraded',stopReason:'disabled',executedStrategy:'direct'});
  expect((await service.search(authorized,input)).stopReason).toBe('disabled');
  expect((await search.search(authorized,{query:'x7'})).executedStrategy).toBe('direct');
  expect((await search.search({...authorized,platforms:[]},input)).status).toBe('empty');
  expect(fetchImpl).not.toHaveBeenCalled();
  const result = await search.search(authorized,input);
  expect(result.items.map(i=>i.articleId)).toEqual(['1','2']);
});

it.each([429,502,200])('discards a partial round for a failed or invalid batch, status %i',async code=>{
  const {search,fetchImpl,log} = await judging();
  fetchImpl.mockResolvedValueOnce(Response.json({answers:{}},{status:code}));
  const result = await search.search(authorized,input);
  expect(result).toMatchObject({status:'degraded',executedStrategy:'direct',stopReason:'model_unavailable',scoringRounds:0});
  expect(result.items.map(item=>item.articleId)).toEqual(['1','2']);
  expect(result.items[0]!.evidence[0]).not.toHaveProperty('evidenceScore');
  expect(fetchImpl).toHaveBeenCalledTimes(2);
  expect(log.warn.mock.calls[0]![0]).toMatchObject({inputTokens:913,outputTokens:89,batches:2,unknownUsage:1});
});

it('revalidates dependencies below the limit after inference and discards influenced scores',async()=>{
  const {search,reader,heads,withdraw} = await judging();
  const initial=[...heads];
  reader.readArticles.mockResolvedValueOnce(initial).mockResolvedValueOnce(initial).mockImplementationOnce(async()=>{
    withdraw(15);
    return heads;
  });
  const result = await search.search(authorized,input);
  expect(result).toMatchObject({status:'partial',stopReason:'index_changed',executedStrategy:'direct',scoringRounds:0});
  expect(result.items.map(i=>i.articleId)).toEqual(['1','2']);
  expect(result.items[0]!.evidence[0]).not.toHaveProperty('evidenceScore');
});

it('accounts for in-flight Jev usage on cancellation without disclosing the question',async()=>{
  const {search,judge}=await judging(1,'typesafe');
  const abort=new AbortController();
  vi.spyOn(judge,'evaluateService').mockImplementationOnce(()=>{
    abort.abort();
    return new Promise(()=>{});
  });
  const record=vi.fn<NonNullable<TaskMetrics['recordWorldSearch']>>();
  await expect(withApplicationMetrics({recordWorldSearch:record,recordTaskAttempt:vi.fn()},
    ()=>search.search(authorized,input,abort.signal))).rejects.toMatchObject({code:'WORLD_SEARCH_CANCELLED'});
  expect(record).toHaveBeenCalledTimes(1);
  expect(record.mock.calls[0]?.[2]).toMatchObject({batches:1,inputTokens:0,unknownUsage:1});
  expect(JSON.stringify(record.mock.calls)).not.toContain(input.query);
});

it('reserves time for final checks and never turns failed authorization into a fallback',async()=>{
  const {search,judge} = await judging(2);
  const evaluate = vi.spyOn(judge,'evaluateService');
  evaluate.mockRejectedValueOnce(new JevError('JEV_TIMEOUT'));
  expect(await search.search(authorized,input)).toMatchObject({status:'degraded',stopReason:'budget'});
  expect(evaluate.mock.calls[0]![2]!.timeoutMs).toBeLessThanOrEqual(7500);
  evaluate.mockRejectedValueOnce(new DomainError(403,'FORBIDDEN'));
  await expect(search.search(authorized,input)).rejects.toMatchObject({statusCode:403});
});

const question={query:'root7',strategy:'sag2',limit:10} as const;
function page(...keys:number[]) {
  return {hits:keys.map((key,i)=>({chunkId:key*100,rank:i+1,weight:100-i})),hasMore:false};
}
async function chain(maxHops=2,body='root7 x7') {
  const f=await fixture(await Promise.all([work(1,'入口',body),work(2,'中间','x7 z9'),work(3,'终点','z9')]));
  f.recall.search.mockResolvedValue(page(1));
  const {judge,log,fetchImpl}=await judging(1,'typesafe');
  const index={
    countBody:vi.fn(async (term?:string)=>term?2:100),
    follow:vi.fn(async (_plan:unknown,term:string)=>term==='x7'?page(1,2):page(2,3)),
  };
  const search=new WorldSearchService(f.reader,f.recall,log,judge,{index,maxHops});
  return {...f,judge,log,fetchImpl,index,search};
}

it.each([0,1,2])('honors the server hop limit %i, including the R0-only rollback',async maxHops=>{
  const {search,index,log,fetchImpl}=await chain(maxHops);
  const result=await search.search(authorized,question);
  expect(result).toMatchObject({status:'ok',scoringRounds:maxHops+1,expansionRounds:maxHops,
    stopReason:maxHops?'hop_limit':'reranked'});
  expect(result.items.map(i=>i.evidence[0]!.firstHop)).toEqual([0,1,2].slice(0,maxHops+1));
  expect(fetchImpl).toHaveBeenCalledTimes(maxHops+1);
  expect(index.follow.mock.calls.map(call=>call[1])).toEqual(['x7','z9'].slice(0,maxHops));
  expect(index.countBody).toHaveBeenCalledTimes([0,3,4][maxHops]!);
  expect(log.info.mock.calls[0]![0]).toMatchObject({judgments:[1,3,6][maxHops],activated:maxHops,newCandidates:maxHops});
  expect(JSON.stringify(log.info.mock.calls)).not.toMatch(/x7|z9|root7|入口/);
  expect(JSON.stringify(result)).not.toMatch(/via|seedId|weight|chunkId/);
});

it('stops before counting when scores are zero or only title, question and numeric noise remain',async()=>{
  const {search,index,fetchImpl}=await chain();
  fetchImpl.mockResolvedValueOnce(Response.json({model:'jev-1.16.0',answers:{e00:{type:'noul',noul:0}},
    usage:{input_tokens:12,output_tokens:1}}));
  expect((await search.search(authorized,question)).stopReason).toBe('no_seed');
  expect(index.countBody).not.toHaveBeenCalled();
  const other=await chain(2,'root7 1234。');
  expect((await other.search.search(authorized,question)).stopReason).toBe('no_term');
  expect(other.index.countBody).not.toHaveBeenCalled();
});

it('does not rescore old or invisible hits, and enlarges each exhausted prefix only once',async()=>{
  const {search,index,fetchImpl,withdraw,reader}=await chain();
  withdraw(2);
  index.follow.mockResolvedValue({...page(1,2),hasMore:true});
  expect(await search.search(authorized,question)).toMatchObject({status:'partial',stopReason:'window_limit',
    scoringRounds:1,items:[{articleId:'1'}]});
  expect(index.follow).toHaveBeenCalledTimes(2);
  expect(reader.readChunks.mock.calls.map(c=>c[0])).toEqual([[100],[200]]);
  expect(reader.readBlocks).toHaveBeenCalledTimes(1);
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});

it('retains the last complete scores on statistics failures but propagates access and branch errors',async()=>{
  const {search,index,fetchImpl}=await chain();
  const unavailable=new SearchIndexError('WORLD_STORE_UNAVAILABLE',true);
  index.countBody.mockRejectedValueOnce(unavailable);
  expect(await search.search(authorized,question)).toMatchObject({status:'degraded',stopReason:'stats_unavailable',
    scoringRounds:1,expansionRounds:0,items:[{articleId:'1',evidence:[{evidenceScore:0.1}]}]});
  expect(index.follow).not.toHaveBeenCalled();
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  index.countBody.mockRejectedValueOnce(new DomainError(403,'FORBIDDEN'));
  await expect(search.search(authorized,question)).rejects.toMatchObject({statusCode:403});
  index.follow.mockRejectedValueOnce(unavailable);
  await expect(search.search(authorized,question)).rejects.toMatchObject({statusCode:503});
});

it.each([1,2])('discards the entire failed expansion R%i and reports its cost separately',async failed=>{
  const {search,fetchImpl,log}=await chain();
  const success=fetchImpl.getMockImplementation()!;
  for (let i=0;i<failed;i++) fetchImpl.mockImplementationOnce(success);
  fetchImpl.mockResolvedValueOnce(Response.json({answers:{e00:{type:'noul',noul:1}}}));
  const result=await search.search(authorized,question);
  expect(result).toMatchObject({status:'degraded',stopReason:'model_unavailable',executedStrategy:'sag2',
    scoringRounds:failed,expansionRounds:failed-1});
  expect(result.items.map(i=>i.articleId)).toEqual(['1','2'].slice(0,failed));
  expect(result.items.every(i=>i.evidence[0]!.evidenceScore===0.1)).toBe(true);
  expect(log.warn.mock.calls[0]![0]).toMatchObject({unknownUsage:1,batches:failed+1,inputTokens:913*failed});
});

it('rechecks both historical and newly added context before model dispatch and after the final call',async()=>{
  const f=await chain();
  f.index.follow.mockImplementationOnce(async()=>{f.withdraw(1);return page(2);});
  expect(await f.search.search(authorized,question)).toMatchObject({stopReason:'index_changed',items:[]});
  expect(f.fetchImpl).toHaveBeenCalledTimes(1);
  const g=await chain();
  const ok=g.fetchImpl.getMockImplementation()!;
  g.fetchImpl.mockImplementationOnce(ok).mockImplementationOnce(ok).mockImplementationOnce(async(...args)=>{
    g.withdraw(2);
    return ok(...args);
  });
  const result=await g.search.search(authorized,{...question,limit:1});
  expect(g.fetchImpl).toHaveBeenCalledTimes(3);
  expect(result).toMatchObject({status:'partial',stopReason:'index_changed',executedStrategy:'direct',
    scoringRounds:0,expansionRounds:0,items:[{articleId:'1'}]});
  expect(result.items[0]!.evidence[0]).not.toHaveProperty('evidenceScore');
});

it('cancels expansion without falling back, and returns R0 on a soft model timeout',async()=>{
  const f=await chain();
  const controller=new AbortController();
  f.index.follow.mockImplementationOnce(async()=>{controller.abort();return page(2);});
  await expect(f.search.search(authorized,question,controller.signal)).rejects.toMatchObject({statusCode:499});
  expect(f.fetchImpl).toHaveBeenCalledTimes(1);
  const g=await chain();
  g.index.follow.mockImplementationOnce(async()=>{
    vi.spyOn(g.judge,'evaluateService').mockRejectedValueOnce(new JevError('JEV_TIMEOUT'));
    return page(2);
  });
  expect(await g.search.search(authorized,question)).toMatchObject({status:'partial',stopReason:'budget',
    scoringRounds:1,expansionRounds:0,items:[{articleId:'1'}]});
});

it('bounds three full pools, interleaves branches and shares context across provider batches',async()=>{
  const rows = await Promise.all(Array.from({length:56},(_,i)=>work(i+1,'title'+(i+1),'root7 term'+(i+1))));
  const {reader,recall}=await fixture(rows);
  recall.search.mockResolvedValue(page(...Array.from({length:16},(_,i)=>i+1)));
  const {judge,log,fetchImpl}=await judging();
  const follow=vi.fn(async (_plan:unknown,term:string)=>{
    const first=term==='term10'?17:term==='term4'?27:term==='term1'?37:47;
    return page(1,first,...Array.from({length:10},(_,i)=>first+i+1));
  });
  const search=new WorldSearchService(reader,recall,log,judge,{maxHops:2,index:{
    countBody:async term=>term?2:100,follow,
  }});
  expect(await search.search(authorized,question)).toMatchObject({scoringRounds:3,expansionRounds:2});
  expect(log.info.mock.calls[0]![0]).toMatchObject({maxHops:2,judgments:48,batches:6,newCandidates:16,newByHop:[11,5]});
  const states=fetchImpl.mock.calls.map(([,init])=>JSON.parse(String(init?.body)).state);
  const titles=(at:number)=>Object.values<{title:string}>({...states[at].candidates,...states[at+1].candidates})
    .map(r=>r.title);
  expect(titles(2).slice(0,9)).toEqual([1,2,3,10,4,17,27,18,28].map(n=>'title'+n));
  expect(titles(4)).toHaveLength(16);
  expect(titles(4).slice(0,5)).toEqual(titles(2).slice(0,5));
  for (const at of [2,4]) {
    expect(states[at].context).toHaveLength(4);
    expect(states[at].context).toEqual(states[at+1].context);
    expect(JSON.stringify(states[at].context)).not.toContain('e-1');
  }
  expect(follow).toHaveBeenCalledTimes(4);
});

it('cancels sibling frequency requests and preserves the previously judged pool',async()=>{
  const {reader,recall,judge,index}=await chain();
  const pending:AbortSignal[]=[];
  const search=new WorldSearchService(reader,recall,undefined,judge,{maxHops:1,index:{
    follow:index.follow,
    countBody:async(term,signal)=>{
      if (!term) throw new SearchIndexError('WORLD_STORE_UNAVAILABLE',true);
      pending.push(signal);
      return new Promise<number>((_resolve,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
    },
  }});
  expect(await search.search(authorized,question)).toMatchObject({stopReason:'stats_unavailable',scoringRounds:1});
  expect(pending).toHaveLength(2);
  expect(pending.every(s=>s.aborted)).toBe(true);
  expect(index.follow).not.toHaveBeenCalled();
});

it('lets the final round overturn protected seeds and earlier high scores',async()=>{
  const {search,fetchImpl}=await chain();
  for (const scores of [[1],[0.98,0.04],[0,0.5,0.93]]) {
    fetchImpl.mockResolvedValueOnce(Response.json({model:'jev-1.16.0',usage:{input_tokens:123,output_tokens:20},
      answers:Object.fromEntries(scores.map((noul,i)=>['e0'+i,{type:'noul',noul}]))}));
  }
  const result=await search.search(authorized,question);
  expect(result.items.map(item=>[item.articleId,item.evidence[0]!.evidenceScore]))
    .toEqual([['3',0.93],['2',0.5],['1',0]]);
});
