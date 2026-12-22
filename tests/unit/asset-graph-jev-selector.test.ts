import { expect, it, vi } from 'vitest';
import { createJevClient } from '../../src/lib/jev/index.js';
import { mergeGraphCandidates, type GraphMatch } from '../../src/modules/asset-graph/candidates.js';
import { createGraphReviewer } from '../../src/modules/asset-graph/jev-selector.js';
import type { graphGenerator } from '../../src/modules/asset-graph/matcher.js';

const config = {apiKey: 'fixture-key', model: 'jev-1.16.0', timeoutMs: 10000};
const scope = {userId: 'private-account', sessionId: 'private-session', traceId: 'private-trace'};
const samples = [
  ['自由意志是否存在？', '决定论批判自由意志。'],
  ['选项过多导致决策困难。', '减少套餐数量可降低顾客的决策成本。'],
  ['绘画留白给观者想象空间。', '小说留白让读者参与意义建构。'],
  ['负反馈机制通过反向作用修正偏差。', '生理负反馈抵消体温变化。'],
  ['解释力相当时选择简单理论。', '泛化能力相当时优先选择参数较少的模型。'],
  ['飞轮可储存机械能。', '营销飞轮强调客户增长。'],
] as const;
const candidates: GraphMatch[] = samples.map(([source, excerpt], index) => ({
  asset_id: 'private-asset-' + index, generation: String(index+1), source, excerpt,
  sourceTitle: '阅读记录', targetTitle: '材料摘录', similarity: .6,
}));
const deepCandidates = mergeGraphCandidates({direct:[], deep:candidates});

function context() {
  return {scope, signal: new AbortController().signal, authorize: vi.fn(async () => {})};
}

function scores(values: number[][]) {
  return Response.json({model: config.model, usage: {input_tokens: 10, output_tokens: 5},
    answers: Object.fromEntries(values.flatMap(([evidence, deep], index) => [
      ['p' + index + '_q1', {type: 'noul', noul: evidence}],
      ['p' + index + '_q3', {type: 'noul', noul: deep}],
    ]))});
}

it('reviews at most three deep candidates with E and U only', async () => {
  const generate = vi.fn<ReturnType<typeof graphGenerator>>();
  const fetchImpl = vi.fn<typeof fetch>(async () => scores([
    [.99, .94], [.90, .95], [.99, .99],
  ]));
  const review = createGraphReviewer('jev', generate, createJevClient(config, {fetchImpl}));
  const call = context();
  expect(await review(deepCandidates, call)).toEqual([1,2].map(index =>
    ({assetId:candidates[index]!.asset_id, displayPriority:1})));
  expect(call.authorize).toHaveBeenCalledOnce();
  expect(fetchImpl).toHaveBeenCalledOnce();
  expect(generate).not.toHaveBeenCalled();
  const body = JSON.parse(String(fetchImpl.mock.calls[0]![1]?.body));
  expect(body.state.pairs).toEqual(candidates.slice(0,3).map(({source, excerpt, sourceTitle, targetTitle}, index) =>
    ({id: 'p' + index, source: sourceTitle + '\n' + source, excerpt: targetTitle + '\n' + excerpt})));
  expect(Object.keys(body.questions)).toEqual(['p0_q1','p0_q3','p1_q1','p1_q3','p2_q1','p2_q3']);
  for (const [key, question] of Object.entries<{type: string; instructions: string}>(body.questions)) {
    expect(question.type).toBe('noul');
    expect(question.instructions.match(/\bp\d+\b/g)).toEqual([key.split('_')[0]]);
  }
  expect(JSON.stringify(body)).not.toContain('private-');
});

it('fits all three deep candidates in one JevModel request', async () => {
  const fetchImpl = vi.fn<typeof fetch>(async () => scores([[.95,.99],[.90,.95],[.9,.99]]));
  const generate = vi.fn<ReturnType<typeof graphGenerator>>();
  const client = createJevClient({provider:'jevmodel',apiKeys:['key-a'],model:config.model,timeoutMs:config.timeoutMs}, {fetchImpl});
  const review = createGraphReviewer('jev', generate, client);
  expect(await review(deepCandidates, context())).toEqual(candidates.slice(0,3).map(candidate =>
    ({assetId:candidate.asset_id, displayPriority:1})));
  expect(fetchImpl).toHaveBeenCalledOnce();
  const [url, init] = fetchImpl.mock.calls[0]!;
  expect(url).toBe('https://jevmodel.org/v1/systemone');
  expect(Object.keys(JSON.parse(String(init?.body)).questions)).toHaveLength(6);
  expect(generate).not.toHaveBeenCalled();
});

it('skips a model with no remaining candidates and preserves both deep thresholds', async () => {
  const generate = vi.fn<ReturnType<typeof graphGenerator>>();
  const fetchImpl = vi.fn<typeof fetch>(async () => scores([[.899,.99],[.99,.949],[.90,.95]]));
  const review = createGraphReviewer('jev', generate, createJevClient(config, {fetchImpl}));
  const call = context();
  expect(await review([], call)).toEqual([]);
  expect(call.authorize).not.toHaveBeenCalled();
  expect(fetchImpl).not.toHaveBeenCalled();
  expect(await review(deepCandidates, call)).toEqual([{assetId:candidates[2]!.asset_id,displayPriority:1}]);
  expect(fetchImpl).toHaveBeenCalledOnce();
  expect(generate).not.toHaveBeenCalled();
});

it('propagates capacity feedback and stops before transport when authorization fails', async () => {
  const generate = vi.fn<ReturnType<typeof graphGenerator>>();
  const fetchImpl = vi.fn<typeof fetch>(async () => new Response('', {status: 429, headers: {'retry-after': '90'}}));
  const review = createGraphReviewer('jev', generate, createJevClient(config, {fetchImpl}));
  const call = context();
  call.authorize.mockRejectedValueOnce(new Error('FIXTURE_STALE'));
  await expect(review(deepCandidates.slice(0, 1), call)).rejects.toThrow('FIXTURE_STALE');
  expect(fetchImpl).not.toHaveBeenCalled();
  await expect(review(deepCandidates.slice(0, 1), call)).rejects.toMatchObject({code: 'JEV_RATE_LIMITED', retryable: true, retryAfterMs: 90000});
  expect(fetchImpl).toHaveBeenCalledOnce();
  expect(generate).not.toHaveBeenCalled();
});

it('supports DeepSeek as an explicit deep-only review provider', async () => {
  const generate = vi.fn<ReturnType<typeof graphGenerator>>(async () => ({selected: [0,1,2], displayPriorities: [2,3,1]}));
  const call = context();
  const review = createGraphReviewer('deepseek', generate);
  expect(await review(deepCandidates, call)).toEqual([1,2].map(index =>
    ({assetId:candidates[index]!.asset_id, displayPriority:1})));
  expect(call.authorize).toHaveBeenCalledOnce();
  expect(generate).toHaveBeenCalledExactlyOnceWith({step: 'select', candidates: candidates.slice(0,3).map(candidate =>
    ({source:candidate.source,excerpt:candidate.excerpt}))}, scope, call.signal);
});

it('shares E for overlap and accepts independent D at 0.95 while preserving the E/D and E/U gates', async () => {
  const matches = mergeGraphCandidates({deep: candidates.slice(0,3),
    direct:[candidates[0]!,...candidates.slice(3)]});
  const values: Record<string, number> = {
    p0_q1:.90,p0_q2:.95,p0_q3:.95,
    p1_q1:.90,p1_q3:.95,
    p2_q1:.89,p2_q3:.99,
    p3_q1:.62,p3_q2:.95,
    p4_q1:.84,p4_q2:.949,
    p5_q1:.85,p5_q2:.85,
  };
  const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    expect(Object.keys(body.questions)).toEqual(Object.keys(values));
    expect(body.state.pairs).toHaveLength(6);
    return Response.json({model:config.model,usage:{input_tokens:10,output_tokens:5},
      answers:Object.fromEntries(Object.entries(values).map(([key,noul])=>[key,{type:'noul',noul}]))});
  });
  const generate = vi.fn<ReturnType<typeof graphGenerator>>();
  const review = createGraphReviewer('jev',generate,createJevClient(config,{fetchImpl}));
  const call = context();
  expect(await review(matches,call)).toEqual([
    {assetId:candidates[0]!.asset_id,displayPriority:3},
    {assetId:candidates[1]!.asset_id,displayPriority:1},
    {assetId:candidates[3]!.asset_id,displayPriority:2},
    {assetId:candidates[5]!.asset_id,displayPriority:2},
  ]);
  expect(fetchImpl).toHaveBeenCalledOnce();
  expect(call.authorize).toHaveBeenCalledOnce();
  expect(generate).not.toHaveBeenCalled();
});

it.each(['typesafe','jevmodel'] as const)('fits four direct and three disjoint deep candidates within %s limits', async provider => {
  const seventh = {...candidates[5]!,asset_id:'private-asset-6',generation:'7'};
  const matches = mergeGraphCandidates({deep:candidates.slice(0,3),direct:[...candidates.slice(3),seventh]});
  const fetchImpl = vi.fn<typeof fetch>(async (_url,init) => {
    const body = JSON.parse(String(init?.body));
    const keys = Object.keys(body.questions);
    expect(keys.length).toBe(body.state.pairs.length*2);
    expect(keys.length).toBeLessThanOrEqual(provider==='typesafe'?32:8);
    for (const {id} of body.state.pairs) expect(keys.filter(key=>key.startsWith(id+'_'))).toHaveLength(2);
    return Response.json({model:config.model,usage:{input_tokens:10,output_tokens:5},
      answers:Object.fromEntries(keys.map(key=>[key,{type:'noul',noul:.99}]))});
  });
  const generate = vi.fn<ReturnType<typeof graphGenerator>>();
  const client = createJevClient(provider==='typesafe'?config:{provider:'jevmodel',apiKeys:['key-a'],model:config.model,timeoutMs:config.timeoutMs},{fetchImpl});
  const review = createGraphReviewer('jev',generate,client);
  const call = context();
  expect(await review(matches,call)).toEqual(matches.map(match=>({assetId:match.asset_id,displayPriority:match.reviewMask})));
  expect(fetchImpl).toHaveBeenCalledTimes(provider==='typesafe'?1:2);
  expect(call.authorize).toHaveBeenCalledTimes(provider==='typesafe'?1:2);
});
