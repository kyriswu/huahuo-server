import { expect, it, vi } from 'vitest';
import { createJevClient } from '../../src/lib/jev/index.js';
import type { GraphMatch } from '../../src/modules/asset-graph/candidates.js';
import { createGraphReviewer } from '../../src/modules/asset-graph/jev-selector.js';
import type { graphGenerator } from '../../src/modules/asset-graph/matcher.js';

const config = {apiKey: 'fixture-key', model: 'jev-1.16.0', timeoutMs: 10000};
const scope = {userId: 'private-account', sessionId: 'private-session', traceId: 'private-trace'};
const samples = [
  ['自由意志', '自由意志是否存在？', '决定论批判自由意志。'],
  ['选择悖论', '选项过多导致决策困难。', '减少套餐数量可降低顾客的决策成本。'],
  ['留白', '绘画留白给观者想象空间。', '小说留白让读者参与意义建构。'],
  ['负反馈', '负反馈机制通过反向作用修正偏差。', '生理负反馈抵消体温变化。'],
  ['奥卡姆剃刀', '解释力相当时选择简单理论。', '泛化能力相当时优先选择参数较少的模型。'],
  ['飞轮', '飞轮可储存机械能。', '营销飞轮强调客户增长。'],
] as const;
const candidates: GraphMatch[] = samples.map(([, source, excerpt], index) => ({
  asset_id: 'private-asset-' + index, generation: String(index+1), source, excerpt,
  sourceTitle: '阅读记录', targetTitle: '材料摘录', channel: index < 3 ? 'vector' : 'keyword',
}));

function context() {
  return {scope, signal: new AbortController().signal, authorize: vi.fn(async () => {})};
}

function scores(values: number[][]) {
  return Response.json({model: config.model, usage: {input_tokens: 10, output_tokens: 5},
    answers: Object.fromEntries(values.flatMap((row, index) => row.map((noul, dimension) =>
      ['p' + index + '_q' + (dimension + 1), {type: 'noul', noul}])))});
}

it('batches two keyword and three vector questions and takes the union of six direct and two deep selections', async () => {
  const generate = vi.fn<ReturnType<typeof graphGenerator>>();
  const fetchImpl = vi.fn<typeof fetch>(async () => scores([
    [.85, .85, .10], [.90, .10, .95], [.90, .90, .95],
    [.85, .85], [.85, .99], [.849, .99],
  ]));
  const review = createGraphReviewer('jev', generate, createJevClient(config, {fetchImpl}));
  const call = context();
  expect(await review(candidates, call)).toEqual([[2,3],[0,2],[3,2],[4,2],[5,2],[1,1]].map(([index, displayPriority]) => ({assetId:candidates[index!]!.asset_id, displayPriority})));
  expect(call.authorize).toHaveBeenCalledOnce();
  expect(fetchImpl).toHaveBeenCalledOnce();
  expect(generate).not.toHaveBeenCalled();
  const body = JSON.parse(String(fetchImpl.mock.calls[0]![1]?.body));
  expect(body.state.pairs).toEqual(candidates.map(({source, excerpt, sourceTitle, targetTitle}, index) =>
    ({id: 'p' + index, source: sourceTitle + '\n' + source, excerpt: targetTitle + '\n' + excerpt})));
  expect(Object.keys(body.questions)).toHaveLength(15);
  expect(Object.keys(body.questions).filter(key=>key.endsWith('_q3'))).toEqual(['p0_q3','p1_q3','p2_q3']);
  for (const [key, question] of Object.entries<{type: string; instructions: string}>(body.questions)) {
    expect(question.type).toBe('noul');
    expect(question.instructions.match(/\bp\d+\b/g)).toEqual([key.split('_')[0]]);
  }
  expect(JSON.stringify(body)).not.toContain('private-');
});

it('submits graph batches within JevModel question limits and preserves the global ranking', async () => {
  const values = [
    [.85, .85, .10], [.90, .10, .95], [.90, .90, .95],
    [.85, .85], [.85, .99], [.849, .99],
  ];
  const fetchImpl = vi.fn<typeof fetch>(async (_, init) => {
    const body = JSON.parse(String(init?.body));
    const answerKeys = Object.keys(body.questions);
    const answers = Object.fromEntries(answerKeys.map(key => {
      const [pair, criterion] = key.split('_');
      return [key, {type: 'noul', noul: values[Number(pair!.slice(1))]![Number(criterion!.slice(1)) - 1]}];
    }));
    return Response.json({model: config.model, usage: {input_tokens: 10, output_tokens: 5}, answers});
  });
  const generate = vi.fn<ReturnType<typeof graphGenerator>>();
  const client = createJevClient({provider: 'jevmodel', apiKeys: ['key-a','key-b','key-c'],
    model: config.model, timeoutMs: config.timeoutMs}, {fetchImpl});
  const review = createGraphReviewer('jev', generate, client);
  const call = context();
  expect(await review(candidates, call)).toEqual([[2,3],[0,2],[3,2],[4,2],[5,2],[1,1]].map(([index, displayPriority]) => ({assetId:candidates[index!]!.asset_id, displayPriority})));
  expect(call.authorize).toHaveBeenCalledTimes(3);
  expect(fetchImpl).toHaveBeenCalledTimes(3);
  for (const [index, [url, init]] of fetchImpl.mock.calls.entries()) {
    expect(url).toBe('https://jevmodel.org/v1/systemone');
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer key-' + ['a','b','c'][index % 3]);
    const body = JSON.parse(String(init?.body));
    expect(body.state.pairs.map((pair: {id: string}) => pair.id)).toEqual(['p' + index * 2, 'p' + (index * 2 + 1)]);
    expect(Object.keys(body.questions)).toHaveLength([6,5,4][index]!);
  }
  expect(generate).not.toHaveBeenCalled();
});

it('does not call Jev for an empty candidate set or fall back for legitimate low probabilities', async () => {
  const generate = vi.fn<ReturnType<typeof graphGenerator>>();
  const fetchImpl = vi.fn<typeof fetch>(async () => scores([[.84, .969, .99]]));
  const review = createGraphReviewer('jev', generate, createJevClient(config, {fetchImpl}));
  const call = context();
  expect(await review([], call)).toEqual([]);
  expect(call.authorize).not.toHaveBeenCalled();
  expect(fetchImpl).not.toHaveBeenCalled();
  expect(await review(candidates.slice(0, 1), call)).toEqual([]);
  expect(fetchImpl).toHaveBeenCalledOnce();
  fetchImpl.mockResolvedValueOnce(scores([[.40, .97, .99]]));
  expect(await review(candidates.slice(0, 1), call)).toEqual([{assetId:candidates[0]!.asset_id, displayPriority:2}]);
  fetchImpl.mockResolvedValueOnce(scores([[.90, .1, .95]]));
  expect(await review(candidates.slice(0, 1), call)).toEqual([{assetId:candidates[0]!.asset_id, displayPriority:1}]);
  expect(generate).not.toHaveBeenCalled();
});

it('counts a dual-qualified asset in both independent selections and emits one relation', async () => {
  const generate = vi.fn<ReturnType<typeof graphGenerator>>();
  const sixVectors = candidates.map(candidate => ({...candidate, channel: 'vector' as const}));
  const fetchImpl = vi.fn<typeof fetch>(async () => scores([
    [.95,.97,.97], [.95,.97,.97], [.95,.97,.97],
    [.95,.97,.10], [.95,.10,.97], [.95,.10,.97],
  ]));
  const review = createGraphReviewer('jev', generate, createJevClient(config, {fetchImpl}));
  expect(await review(sixVectors, context())).toEqual([[0,3],[1,3],[2,2],[3,2]].map(([index, displayPriority]) =>
    ({assetId:candidates[index!]!.asset_id, displayPriority})));
});

it('keeps all six direct assets and at most two deep attributes even when every candidate qualifies for both', async () => {
  const generate = vi.fn<ReturnType<typeof graphGenerator>>();
  const sixVectors = candidates.map(candidate => ({...candidate, channel: 'vector' as const}));
  const fetchImpl = vi.fn<typeof fetch>(async () => scores(sixVectors.map(() => [.95,.98,.99])));
  const review = createGraphReviewer('jev', generate, createJevClient(config, {fetchImpl}));
  expect(await review(sixVectors, context())).toEqual(sixVectors.map((candidate,index) =>
    ({assetId:candidate.asset_id,displayPriority:index<2?3:2})));
});

it('propagates capacity feedback and stops before transport when authorization fails', async () => {
  const generate = vi.fn<ReturnType<typeof graphGenerator>>();
  const fetchImpl = vi.fn<typeof fetch>(async () => new Response('', {status: 429, headers: {'retry-after': '90'}}));
  const review = createGraphReviewer('jev', generate, createJevClient(config, {fetchImpl}));
  const call = context();
  call.authorize.mockRejectedValueOnce(new Error('FIXTURE_STALE'));
  await expect(review(candidates.slice(0, 1), call)).rejects.toThrow('FIXTURE_STALE');
  expect(fetchImpl).not.toHaveBeenCalled();
  await expect(review(candidates.slice(0, 1), call)).rejects.toMatchObject({code: 'JEV_RATE_LIMITED', retryable: true, retryAfterMs: 90000});
  expect(fetchImpl).toHaveBeenCalledOnce();
  expect(generate).not.toHaveBeenCalled();
});

it('supports DeepSeek as an explicit review provider', async () => {
  const generate = vi.fn<ReturnType<typeof graphGenerator>>(async () => ({selected: [0], displayPriorities: [1]}));
  const call = context();
  const review = createGraphReviewer('deepseek', generate);
  expect(await review(candidates.slice(0, 1), call)).toEqual([{assetId:candidates[0]!.asset_id,displayPriority:1}]);
  expect(call.authorize).toHaveBeenCalledOnce();
  expect(generate).toHaveBeenCalledExactlyOnceWith({step: 'select', candidates: [{source: candidates[0]!.source,
    excerpt: candidates[0]!.excerpt}]}, scope, call.signal);
});
