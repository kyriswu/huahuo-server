import { readdirSync, readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { expect, expectTypeOf, it, vi } from 'vitest';
import { loadJevConfig } from '../../src/config/jev.js';
import { createJevClient } from '../../src/lib/jev/index.js';
import { parseResult, prepare } from '../../src/lib/jev/contracts.js';
import { loadConfig } from '../../src/config/config.js';
import { env } from '../helpers.js';

const settings = {
  ...env, TYPESAFE_API_KEY: 'fixture-key', JEV_MODEL: 'jev-1.14.0',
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
it('requires only the key and pinned model, enables API and Worker, and ignores legacy quota settings', () => {
  expect(loadJevConfig({})).toBeUndefined();
  expect(cfg).toEqual({ apiKey: 'fixture-key', model: 'jev-1.14.0', timeoutMs: 10000 });
  const legacy = { JEV_QUOTA_SCOPE: 'org', JEV_RPS_LIMIT: '0', JEV_TPS_LIMIT: '1', JEV_MAX_IN_FLIGHT: '1' };
  expect(loadJevConfig({ ...settings, ...legacy })).toEqual(cfg);
  expect(loadJevConfig({ ...settings, ...legacy, TYPESAFE_API_KEY: '' })).toBeUndefined();
  for (const [key, value] of Object.entries({
    JEV_MODEL: 'jev-latest', TYPESAFE_API_KEY: 'invalid key', JEV_TIMEOUT_MS: '0',
  })) expect(() => loadJevConfig({ ...settings, [key]: value })).toThrow('INVALID_CONFIG:' + key);
  for (const role of ['api-server', 'worker', 'admin', 'scheduler'] as const)
    expect(loadConfig(role, settings).jev).toEqual(['api-server', 'worker'].includes(role) ? cfg : undefined);
});

it('sends a single typed mixed query, snapshots it and only projects valid answer fields', async () => {
  const fetchImpl = vi.fn<typeof fetch>(async () => Response.json(response));
  const observe = vi.fn();
  const client = createJevClient(cfg, { fetchImpl, observe });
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
  expect(observe).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'success', attempts: 1, actual: 46 }));
});

it('rejects controls, unsafe or oversized state, and malformed questions before sending', () => {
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
    await expect(createJevClient(cfg, { fetchImpl }).evaluate(input)).rejects.toMatchObject({ code, message: code, retryable: false });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

it('returns an unknown network outcome without replaying it', async () => {
  const fetchImpl = vi.fn(async () => { throw new TypeError('private error'); });
  const client = createJevClient(cfg, { fetchImpl });
  await expect(client.evaluate(input)).rejects.toMatchObject({ code: 'JEV_NETWORK_ERROR', retryable: false });
  expect(fetchImpl).toHaveBeenCalledOnce();
});

it('keeps paid transport imports behind the library', () => {
  for (const file of readdirSync('src', { recursive: true, encoding: 'utf8' })) {
    if (!file.endsWith('.ts') || file === 'lib/jev/index.ts' || file === 'integrations/jev/client.ts') continue;
    expect(readFileSync('src/' + file, 'utf8'), file).not.toMatch(/integrations\/jev\/|api\.typesafe\.ai/);
  }
});

it('sends concurrent requests without queueing or charging an estimated token budget', async () => {
  let release!: () => void;
  const responseReady = new Promise<void>(resolve => { release = resolve; });
  const fetchImpl = vi.fn(async () => {
    await responseReady;
    return Response.json(response);
  });
  const client = createJevClient(cfg, { fetchImpl });
  const pending = Promise.all(Array.from({ length: 4 }, () =>
    client.evaluate({ ...input, state: 'x'.repeat(20_000) })));
  try {
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(4));
  } finally { release(); }
  expect(await pending).toHaveLength(4);
});

it('preserves a transport failure when a 200 stream breaks before EOF', async () => {
  const fetchImpl = vi.fn(async () => new Response(new ReadableStream({
    start(controller) { controller.error(new TypeError('socket closed')); },
  })));
  await expect(createJevClient(cfg, { fetchImpl }).evaluate(input))
    .rejects.toMatchObject({ code: 'JEV_NETWORK_ERROR', retryable: false });
  expect(fetchImpl).toHaveBeenCalledOnce();
});

it('runs caller authorization once and never sends after its cancellation', async () => {
  const controller = new AbortController();
  let authorized!: () => void;
  const authorize = vi.fn(() => new Promise<void>(resolve => { authorized = resolve; }));
  const fetchImpl = vi.fn(async () => Response.json(response));
  const client = createJevClient(cfg, { fetchImpl });
  const pending = client.evaluate(input, { signal: controller.signal, authorize });
  await vi.waitFor(() => expect(authorize).toHaveBeenCalledOnce());
  controller.abort();
  await expect(pending).rejects.toThrow('JEV_CANCELLED');
  authorized();
  await sleep(0);
  expect(fetchImpl).not.toHaveBeenCalled();
  await expect(client.evaluate(input, { signal: controller.signal })).rejects.toThrow('JEV_CANCELLED');
  expect(fetchImpl).not.toHaveBeenCalled();
  const allow = vi.fn(async () => undefined);
  await client.evaluate(input, { authorize: allow });
  expect(allow).toHaveBeenCalledOnce();
  expect(fetchImpl).toHaveBeenCalledOnce();
});

it('rejects unsafe usage totals and snapshots without invoking caller accessors', () => {
  expect(() => parseResult({ ...response, usage: { input_tokens: Number.MAX_SAFE_INTEGER, output_tokens: 1 } },
    input.questions, cfg.model)).toThrow('JEV_RESPONSE_INVALID');
  const getter = vi.fn(() => 'changed');
  const state = Object.defineProperty({}, 'key', { enumerable: true, get: getter });
  expect(() => prepare({ ...input, state }, cfg.model)).toThrow('JEV_INPUT_INVALID');
  expect(getter).not.toHaveBeenCalled();
});

it('includes authorization in the timeout and never sends after a late authorization', async () => {
  let authorized!: () => void;
  const authorize = () => new Promise<void>(resolve => { authorized = resolve; });
  const fetchImpl = vi.fn(async () => Response.json(response));
  const client = createJevClient(cfg, { fetchImpl });
  await expect(client.evaluate(input, { timeoutMs: 30, authorize })).rejects.toMatchObject({
    code: 'JEV_TIMEOUT', retryable: false,
  });
  authorized();
  await sleep(0);
  expect(fetchImpl).not.toHaveBeenCalled();
});

it('enforces the overall timeout and caller cancellation during the HTTP request', async () => {
  const fetchImpl = vi.fn<typeof fetch>(async (_, init) => {
    await sleep(5000, undefined, { signal: init?.signal ?? undefined });
    return Response.json(response);
  });
  const client = createJevClient(cfg, { fetchImpl });
  await expect(client.evaluate(input, { timeoutMs: 30 })).rejects.toMatchObject({ code: 'JEV_TIMEOUT', retryable: false });
  const controller = new AbortController();
  const pending = client.evaluate(input, { signal: controller.signal });
  await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2));
  controller.abort();
  await expect(pending).rejects.toMatchObject({ code: 'JEV_CANCELLED', retryable: false });
  expect(fetchImpl).toHaveBeenCalledTimes(2);
});

it.each([[429, 'JEV_RATE_LIMITED', 429], [529, 'JEV_OVERLOADED', 503]] as const)(
  'returns %i and Retry-After to the caller without retrying or cooling down other calls', async (status, code, statusCode) => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json(response));
    fetchImpl.mockResolvedValueOnce(new Response(null, { status, headers: { 'Retry-After': '0.1' } }));
    const observe = vi.fn();
    const client = createJevClient(cfg, { fetchImpl, observe });
    await expect(client.evaluate(input)).rejects.toMatchObject({ code, statusCode, retryable: true, retryAfterMs: 100 });
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(observe).toHaveBeenCalledWith(expect.objectContaining({ outcome: code, attempts: 1, retryAfterMs: 100 }));
    expect(await client.evaluate(input)).toMatchObject({ model: cfg.model });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

it('returns optional Retry-After for date, missing and malformed headers', async () => {
  const date = new Date(Date.now() + 60_000);
  const fetchImpl = vi.fn<typeof fetch>();
  fetchImpl.mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': date.toUTCString() } }))
    .mockResolvedValueOnce(new Response(null, { status: 529 }))
    .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': 'invalid' } }));
  const client = createJevClient(cfg, { fetchImpl });
  const error = await client.evaluate(input).catch(error => error);
  expect(error.retryAfterMs).toBeGreaterThan(58_000);
  expect(error.retryAfterMs).toBeLessThanOrEqual(60_000);
  await expect(client.evaluate(input)).rejects.toMatchObject({ code: 'JEV_OVERLOADED', retryAfterMs: undefined, retryable: true });
  await expect(client.evaluate(input)).rejects.toMatchObject({ code: 'JEV_RATE_LIMITED', retryAfterMs: undefined, retryable: true });
  expect(fetchImpl).toHaveBeenCalledTimes(3);
});
