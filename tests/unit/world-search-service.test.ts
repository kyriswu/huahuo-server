import { expect, it, vi } from 'vitest';
import type { WorldArticle } from '../../src/integrations/search-index/world.js';
import { SearchIndexError } from '../../src/lib/search-index/types.js';
import { readWorldFragment } from '../../src/modules/external-world/read.js';
import { WorldSearchService } from '../../src/modules/external-world/search/service.js';
import { caller, work, worldCorpus } from '../world-search-fixture.js';

function fixture(rows = worldCorpus(0)) {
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
  const {service,reader,heads,blocks} = fixture();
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
  const {service,reader,recall} = fixture();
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
  const {service,reader,heads,withdraw,chunks} = fixture();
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
  const rows = Array.from({length:81},(_,i)=>work(i+1,'x7','正文'));
  const {service,heads,reader,recall}=fixture(rows);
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
  const rows = Array.from({length:24},(_,i)=>work(i+1,'x7','原'.repeat(2000)+'续'.repeat(120)));
  const {service,reader,recall} = fixture(rows);
  const result = await service.search(caller,{query:'x7',limit:10});
  expect(result.status).toBe('ok');
  expect(result.items.map(item=>item.articleId)).toEqual(rows.slice(0,10).map(row=>String(row.head.article_id)));
  expect(result.items.flatMap(item=>item.evidence.map(e=>e.rank))).toEqual(Array.from({length:16},(_,i)=>i+1));
  expect(recall.search).toHaveBeenCalledTimes(1);
  expect(reader.readBlocks.mock.calls[0]![0]).toHaveLength(10);
});

it('does not mask a failed final directory check with earlier verified hits', async () => {
  const {service,reader,heads} = fixture();
  reader.readArticles.mockResolvedValueOnce(heads).mockRejectedValueOnce(new SearchIndexError('WORLD_STORE_UNAVAILABLE',true));
  await expect(service.search(caller,{query:'x7'})).rejects.toMatchObject({code:'WORLD_SEARCH_UNAVAILABLE'});
  expect(reader.readBlocks).toHaveBeenCalledTimes(1);
});

it('uses a source block once, drops redundant spans and preserves cross-block UTF-16 quotes', async () => {
  const row = work(1,'x7','甲'.repeat(4095)+'😀落点'+'乙'.repeat(2200),'douyin',0,[],'transcript');
  const cross = row.chunks.find(c=>c.last_block_id!==c.first_block_id)!;
  row.chunks=[cross,{...cross,id:199},row.chunks[1]!,row.chunks[0]!];
  const {service,reader}=fixture([row]);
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

it.each(['withdraw','rotate','private','change'])('fails closed during source I/O on %s', async action => {
  const {service,reader,heads,withdraw,blocks}=fixture([work(1,'x7','目标文字')]);
  reader.readBlocks.mockImplementationOnce(async () => {
    if (action==='withdraw') withdraw(1);
    if (action==='rotate') heads[0]={...heads[0]!,active_build_id:2};
    if (action==='private') heads[0]={...heads[0]!,access_mode:'private'};
    if (action==='change') heads[0]={...heads[0]!,input_hash:'f'.repeat(64)};
    return blocks;
  });
  expect(await service.search(caller,{query:'x7'})).toMatchObject({status:'partial',stopReason:'index_changed',items:[]});
});

it.each(['fragment','manifest','block','missing'])('never treats corrupt %s as an empty result', async kind => {
  const {service,heads,blocks,chunks}=fixture([work(1,'x7','正文')]);
  if (kind==='fragment') chunks[0]!.fragment_hash='0'.repeat(64);
  if (kind==='manifest') heads[0]!.parts_json='invalid';
  if (kind==='block') blocks[0]!.raw_text='伪造';
  if (kind==='missing') blocks.pop();
  await expect(service.search(caller,{query:'x7'})).rejects.toMatchObject({statusCode:502,code:'WORLD_INTEGRITY_MISMATCH'});
});

it('aborts ongoing work and distinguishes timeout, cancellation and unavailable storage', async () => {
  const {service,recall,reader} = fixture();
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
