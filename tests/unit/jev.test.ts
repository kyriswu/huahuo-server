import { readdirSync, readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { expect, expectTypeOf, it, vi } from 'vitest';
import { loadJevConfig } from '../../src/config/jev.js';
import { createJevClient } from '../../src/lib/jev/index.js';
import { parseResult, prepare } from '../../src/lib/jev/contracts.js';
import { loadConfig } from '../../src/config/config.js';
import { env } from '../helpers.js';

const settings = {
  ...env, TYPESAFE_API_KEY: 'fixture-key', JEV_MODEL: 'jev-1.14.0', JEV_QUOTA_SCOPE: 'org',
  JEV_RPS_LIMIT: '50', JEV_TPS_LIMIT: '50000', JEV_MAX_IN_FLIGHT: '3',
};
const cfg = loadJevConfig(settings)!;
const input = {
  state: [{ text: '明天开会' }],
  questions: {
    intent: { type: 'choice', instructions: '意图', criteria: { meet: '开会', other: '其他' } },
    urgent: { type: 'score', instructions: '紧急程度', criteria: ['低', '中', '高'] },
    deadline: { type: 'noul', instructions: '有截止时间吗' },
  },
} as const;
const answers = {
  deadline: { type: 'noul', noul: 0.8, internal: 'private' },
  urgent: { type: 'score', score: 1.7, legend: { '0': '低', '1': '中', '2': '高' },
    probabilities: { '0': 0.1, '1': 0.1, '2': 0.8 }, confidence: 0.55 },
  intent: { type: 'choice', choice: 'meet', probabilities: { meet: 0.9, other: 0.1 }, confidence: 0.8 },
};
const response = { answers, model: cfg.model, usage: { input_tokens: 31, output_tokens: 15 } };
const redis = () => ({ eval: vi.fn(async () => [0, 800, 1, 800, 1]) });

it('requires complete, pinned configuration and only enables API and Worker', () => {
  expect(loadJevConfig({})).toBeUndefined();
  for (const [key, value] of Object.entries({
    JEV_MODEL: 'jev-latest', TYPESAFE_API_KEY: '', JEV_QUOTA_SCOPE: '{wrong}', JEV_RPS_LIMIT: '0',
    JEV_TPS_LIMIT: '', JEV_MAX_IN_FLIGHT: '-2', JEV_QUOTA_HEADROOM: '1', JEV_TIMEOUT_MS: '0',
  })) expect(() => loadJevConfig({ ...settings, [key]: value })).toThrow('INVALID_CONFIG:' + key);
  for (const role of ['api-server', 'worker', 'admin', 'scheduler'] as const)
    expect(loadConfig(role, settings).jev).toEqual(['api-server', 'worker'].includes(role) ? cfg : undefined);
});

it('sends a single typed mixed query, snapshots it and only projects valid answer fields', async () => {
  const fetchImpl = vi.fn<typeof fetch>(async () => Response.json(response));
  const coordination = redis();
  const client = createJevClient(cfg, coordination, { fetchImpl });
  const copy = structuredClone(input);
  const pending = client.evaluate(copy);
  Object.assign(copy.questions.intent.criteria, { meet: 'modified' });
  const result = await pending;
  expectTypeOf(result.answers.intent.choice).toEqualTypeOf<'meet' | 'other'>();
  expectTypeOf(result.answers.deadline.noul).toEqualTypeOf<number>();
  expect(fetchImpl).toHaveBeenCalledOnce();
  const [url, init] = fetchImpl.mock.calls[0]!;
  expect(url).toBe('https://api.typesafe.ai/v1/systemone');
  expect(init?.redirect).toBe('error');
  expect(new Headers(init?.headers).get('authorization')).toBe('Bearer fixture-key');
  expect(JSON.parse(String(init?.body))).toEqual({ ...input, model: cfg.model });
  expect(result.answers.deadline).toEqual({ type: 'noul', noul: 0.8 });
  expect(result.answers.urgent.score).toBe(1.7);
  expect(result.usage).toEqual({ inputTokens: 31, outputTokens: 15 });
  expect(coordination.eval).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(coordination.eval.mock.calls)).not.toContain('开会');
});

it('rejects controls, unsafe or oversized state, and malformed questions before admission', () => {
  const cycle: unknown[] = [];
  cycle.push(cycle);
  const q = input.questions.deadline;
  for (const value of [
    ...[null, '', true, 1, cycle, { n: Infinity }, new Date(), 'x'.repeat(262145)].map(state => ({ ...input, state })),
    ...[{}, { constructor: q }, { 'a.b': q }, { a: { ...q, type: 'box' } }, { a: { ...q, instructions: ' ' } },
      { a: { ...input.questions.intent, criteria: { one: '1' } } }, { a: { ...q, criteria: [] } },
      Object.fromEntries(Array.from({ length: 33 }, (_, i) => ['q' + i, q]))].map(questions => ({ ...input, questions })),
    { ...input, model: 'other' }, { ...input, userId: 'user' }, { ...input, url: 'http://example.com' },
  ]) expect(() => prepare(value, cfg.model)).toThrow(/JEV_INPUT/);
});

it('rejects partial answers, wrong types, score ranges, probabilities, labels and invalid usage', () => {
  for (const invalid of [
    { ...response, model: 'other' }, { ...response, usage: { input_tokens: -1, output_tokens: 0 } },
    { ...response, answers: {} }, ...[
      { intent: { ...answers.intent, choice: 'unknown' } },
      { intent: { ...answers.intent, probabilities: { meet: 0.99, other: 0.9 } } },
      { intent: { ...answers.intent, confidence: 2 } },
      { urgent: { ...answers.urgent, score: 3 } }, { urgent: { ...answers.urgent, legend: {} } },
      { deadline: { ...answers.deadline, noul: -1 } }, { deadline: answers.urgent },
    ].map(change => ({ ...response, answers: { ...answers, ...change } })),
  ]) expect(() => parseResult(invalid, input.questions, cfg.model)).toThrow('JEV_RESPONSE_INVALID');
});

it.each([[401,'JEV_PROVIDER_AUTH_FAILED'],[422,'JEV_INPUT_INVALID'],[500,'JEV_PROVIDER_ERROR'],[200,'JEV_RESPONSE_INVALID']])(
  'sanitizes upstream %s and never retries it', async (status, code) => {
    const fetchImpl = vi.fn(async () => new Response('private', { status: Number(status) }));
    await expect(createJevClient(cfg, redis(), { fetchImpl }).evaluate(input)).rejects.toMatchObject({ code, message: code });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

it('fails closed on coordination errors and preserves unknown leases on network failure', async () => {
  const fetchImpl = vi.fn(async () => { throw new TypeError('private error'); });
  const coordination = redis();
  coordination.eval.mockRejectedValueOnce(new Error('redis'));
  const client = createJevClient(cfg, coordination, { fetchImpl });
  await expect(client.evaluate(input)).rejects.toThrow('JEV_LIMITER_UNAVAILABLE');
  expect(fetchImpl).not.toHaveBeenCalled();
  await expect(client.evaluate(input)).rejects.toThrow('JEV_NETWORK_ERROR');
  expect(fetchImpl).toHaveBeenCalledOnce();
  expect(coordination.eval).toHaveBeenCalledTimes(2);
});

it('keeps paid transport imports behind the library', () => {
  for (const file of readdirSync('src', { recursive: true, encoding: 'utf8' })) {
    if (!file.endsWith('.ts') || file === 'lib/jev/index.ts' || file === 'integrations/jev/client.ts') continue;
    expect(readFileSync('src/' + file, 'utf8'), file).not.toMatch(/integrations\/jev\/|api\.typesafe\.ai/);
  }
});

it('rejects stale permits before dispatch and releases the unused concurrency slot', async () => {
  const coordination = redis();
  coordination.eval.mockImplementationOnce(async () => {
    await sleep(125);
    return [0, 800, 1, 800, 1];
  });
  const fetchImpl = vi.fn(async () => Response.json(response));
  await expect(createJevClient(cfg, coordination, { fetchImpl }).evaluate(input)).rejects.toThrow('JEV_LIMITER_UNAVAILABLE');
  expect(fetchImpl).not.toHaveBeenCalled();
  expect(coordination.eval).toHaveBeenCalledTimes(2);
});

it('keeps a completed result when the Redis settlement response is lost', async () => {
  const coordination = redis(), observe = vi.fn();
  coordination.eval.mockResolvedValueOnce([0, 800, 1, 800, 1]).mockRejectedValueOnce(new Error('redis'));
  const fetchImpl = vi.fn(async () => Response.json(response));
  const result = await createJevClient(cfg, coordination, { fetchImpl, observe }).evaluate(input);
  expect(result.answers.intent.choice).toBe('meet');
  expect(fetchImpl).toHaveBeenCalledOnce();
  expect(observe).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'settlement_failed' }));
});

it('keeps the lease when a 200 stream breaks before EOF', async () => {
  const coordination = redis();
  const fetchImpl = vi.fn(async () => new Response(new ReadableStream({
    start(controller) { controller.error(new TypeError('socket closed')); },
  })));
  await expect(createJevClient(cfg, coordination, { fetchImpl }).evaluate(input)).rejects.toThrow('JEV_NETWORK_ERROR');
  expect(fetchImpl).toHaveBeenCalledOnce();
  expect(coordination.eval).toHaveBeenCalledOnce();
});

it('releases an unused grant that arrives after the caller has cancelled', async () => {
  const controller = new AbortController(), coordination = redis();
  let grant!: (value: number[]) => void;
  coordination.eval.mockImplementationOnce(() => new Promise(resolve => { grant = resolve; }));
  const fetchImpl = vi.fn(async () => Response.json(response));
  const pending = createJevClient(cfg, coordination, { fetchImpl }).evaluate(input, { signal: controller.signal });
  await vi.waitFor(() => expect(coordination.eval).toHaveBeenCalledOnce());
  controller.abort();
  await expect(pending).rejects.toThrow('JEV_CANCELLED');
  grant([0, 800, 1, 800, 1]);
  await sleep(0);
  expect(fetchImpl).not.toHaveBeenCalled();
  expect(coordination.eval).toHaveBeenCalledTimes(2);
  expect(coordination.eval.mock.calls[1]).toContain('finish');
});

it('rejects impossible Redis grants before sending', async () => {
  const fetchImpl = vi.fn(async () => Response.json(response));
  for (const reply of [[0, 0, 0, 0, 0], [0, 800, 1, 799, 1], [0, 800, 1, 800, -1]]) {
    const coordination = redis();
    coordination.eval.mockResolvedValueOnce(reply);
    await expect(createJevClient(cfg, coordination, { fetchImpl }).evaluate(input)).rejects.toThrow('JEV_LIMITER_UNAVAILABLE');
  }
  expect(fetchImpl).not.toHaveBeenCalled();
});

it('rejects unsafe usage totals and snapshots without invoking caller accessors', () => {
  expect(() => parseResult({ ...response, usage: { input_tokens: Number.MAX_SAFE_INTEGER, output_tokens: 1 } },
    input.questions, cfg.model)).toThrow('JEV_RESPONSE_INVALID');
  const getter = vi.fn(() => 'changed');
  const state = Object.defineProperty({}, 'key', { enumerable: true, get: getter });
  expect(() => prepare({ ...input, state }, cfg.model)).toThrow('JEV_INPUT_INVALID');
  expect(getter).not.toHaveBeenCalled();
});

it('returns a completed answer within budget even when settlement stalls', async () => {
  const coordination = redis();
  coordination.eval.mockResolvedValueOnce([0, 800, 1, 800, 1]).mockImplementationOnce(async () => {
    await sleep(400);
    return [0, 0, 1, 500, 0];
  });
  const fetchImpl = vi.fn(async () => Response.json(response)), observe = vi.fn();
  const client = createJevClient(cfg, coordination, { fetchImpl, observe });
  const result = await Promise.race([client.evaluate(input, { timeoutMs: 100 }), sleep(300, 'late')]);
  expect(result).toMatchObject({ model: cfg.model });
  expect(fetchImpl).toHaveBeenCalledOnce();
  expect(observe).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'settlement_failed' }));
});

it('never retries a provider rejection without positive cooldown confirmation', async () => {
  const coordination = redis();
  coordination.eval.mockResolvedValueOnce([0, 800, 1, 800, 1]).mockResolvedValueOnce([0, 0, 1, 800, 0]);
  const fetchImpl = vi.fn(async () => new Response(null, { status: 429 }));
  await expect(createJevClient(cfg, coordination, { fetchImpl }).evaluate(input)).rejects.toThrow('JEV_LIMITER_UNAVAILABLE');
  expect(fetchImpl).toHaveBeenCalledOnce();
});
