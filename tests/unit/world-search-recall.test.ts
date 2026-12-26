import { afterEach, expect, it, vi } from 'vitest';
import { ManticoreClient } from '../../src/integrations/search-index/manticore.js';
import { ManticoreWorldRecall } from '../../src/integrations/search-index/world-recall.js';

const recall = new ManticoreWorldRecall({url:'http://localhost',token:'fixture'});
const signal = new AbortController().signal;
const plan = {terms:['x7','网球'],platforms:['douyin'],publishedFromMs:0,publishedBeforeMs:120};
const hits = [{_id:7,_score:99},{_id:12,_score:99}];
const valid = {timed_out:false,hits:{total:100,total_relation:'eq',hits}};
afterEach(() => { vi.restoreAllMocks(); });

it('separates top-k from exact reads and sends only a bounded structured query', async () => {
  const post = vi.spyOn(ManticoreClient.prototype,'post').mockResolvedValue(valid);
  const result = await recall.search(plan,2,signal);
  expect(result).toEqual({hits:[{chunkId:7,weight:99,rank:1},{chunkId:12,weight:99,rank:2}],hasMore:true});
  const [operation,body,abort] = post.mock.calls[0]!;
  expect(operation).toBe('search');
  expect(abort).toBe(signal);
  expect(JSON.parse(body)).toMatchObject({
    table:'world_search_chunks_v1',sort:[{_score:'desc'},{id:'asc'}],
    options:{ranker:expect.stringContaining('BM25F'),cutoff:0},
    query:{bool:{must:[{match:{'title_terms,topic_terms,body_terms':{query:'x7 网球',operator:'or'}}},
      {in:{platform:['douyin']}},{range:{published_ms:{gte:1,lt:120}}}]}},
  });
  post.mockResolvedValue({...valid,hits:{hits,total:2,total_relation:'gte'}});
  expect((await recall.search(plan,2,signal)).hasMore).toBe(true);
  post.mockResolvedValue({...valid,hits:{hits:[],total:0,total_relation:'eq'}});
  expect(await recall.search(plan,2,signal)).toEqual({hits:[],hasMore:false});
});

it('rejects bad counts, truncation, warnings, corrupt scores and unstable order', async () => {
  const post = vi.spyOn(ManticoreClient.prototype,'post');
  for (const response of [null,{}, {...valid,timed_out:true},{...valid,warning:'warn'},{...valid,error:'error'},
    ...[{total:1},{total_relation:'invalid'},{hits:[hits[0]]},{hits:hits.slice().reverse()},
      {hits:[hits[0],hits[0]]}, ...[{_score:100},{_score:NaN},{_score:-1},{_id:2**53},{_id:0}]
        .map(patch=>({hits:[hits[0],{...hits[1],...patch}]}))].map(patch=>({...valid,hits:{...valid.hits,...patch}}))]) {
    post.mockResolvedValueOnce(response);
    await expect(recall.search(plan,2,signal)).rejects.toThrow('WORLD_RECALL_RESPONSE_INVALID');
  }
});

it('never sends an unrestricted query or raw operators', async () => {
  const post = vi.spyOn(ManticoreClient.prototype,'post');
  for (const patch of [{terms:[]},{platforms:[]},{terms:['@*']},{terms:['x | y']}]) {
    await expect(recall.search({...plan,...patch},2,signal)).rejects.toThrow('WORLD_RECALL_INPUT_INVALID');
  }
  await expect(recall.search(plan,81,signal)).rejects.toThrow('WORLD_RECALL_INPUT_INVALID');
  await expect(recall.search(plan,2,AbortSignal.abort())).rejects.toThrow();
  expect(post).not.toHaveBeenCalled();
});

it('only accepts exact untruncated body frequencies for single tokens and phrases',async()=>{
  const exact={timed_out:false,hits:{total:3,total_relation:'eq',hits:[]}};
  const post=vi.spyOn(ManticoreClient.prototype,'post').mockResolvedValue(exact);
  for (const term of [undefined,'x7','双目 视觉']) expect(await recall.countBody(term,signal)).toBe(3);
  const bodies=post.mock.calls.map(call=>JSON.parse(call[1]));
  expect(bodies.map(b=>b.query)).toEqual([{match_all:{}},{match:{body_terms:'x7'}},
    {match_phrase:{body_terms:'双目 视觉'}}]);
  for (const body of bodies) expect(body).toMatchObject({limit:0,options:{ranker:'none',cutoff:0}});
  for (const response of [{...exact,timed_out:true},{...exact,warning:'warn'},{...exact,error:'invalid'},
    ...[{total:-1},{total:0.5},{total_relation:'gte'},{hits}].map(h=>({...exact,hits:{...exact.hits,...h}}))]) {
    post.mockResolvedValueOnce(response);
    await expect(recall.countBody('x7',signal)).rejects.toThrow('WORLD_RECALL_RESPONSE_INVALID');
  }
});

it('requires only the active phrase and scope, with optional original terms and peers',async()=>{
  const post=vi.spyOn(ManticoreClient.prototype,'post').mockResolvedValue(valid);
  await recall.follow(plan,'双目 视觉',['sensor7'],2,signal);
  const fields='title_terms,topic_terms,body_terms';
  expect(JSON.parse(post.mock.calls[0]![1]).query.bool).toEqual({
    must:[{match_phrase:{[fields]:'双目 视觉'}},{in:{platform:['douyin']}},{range:{published_ms:{gte:1,lt:120}}}],
    should:[{match:{[fields]:{query:'x7 网球',operator:'or'}}},{match:{[fields]:'sensor7'}}],
  });
  for (const term of ['','a  b','a b c d','@*','ab|bc','x7*']) {
    await expect(recall.follow(plan,term,[],12,signal)).rejects.toThrow('WORLD_RECALL_INPUT_INVALID');
    await expect(recall.countBody(term,signal)).rejects.toThrow('WORLD_RECALL_INPUT_INVALID');
  }
  await expect(recall.follow(plan,'ok',[],25,signal)).rejects.toThrow('WORLD_RECALL_INPUT_INVALID');
  await expect(recall.follow(plan,'ok',['a','b','c','d'],12,signal)).rejects.toThrow('WORLD_RECALL_INPUT_INVALID');
  expect(post).toHaveBeenCalledTimes(1);
});
