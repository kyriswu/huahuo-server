import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { fork } from 'node:child_process';
import { createServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { buildApiServer } from '../../src/apps/api-server.js';
import { migrate } from '../../src/db/migrate.js';
import { poolFor } from '../../src/plugins/dependencies.js';
import { createJevClient } from '../../src/lib/jev/index.js';
import { prepare } from '../../src/lib/jev/contracts.js';
import { RedisLimiter } from '../../src/lib/jev/redis-limiter.js';
import { JevService } from '../../src/modules/jev/service.js';
import { insertFixtureSession, insertFixtureUser, testJwtEnv } from './jwt-fixture.js';
import { loadTestConfig } from '../sms-fixture.js';

const db = process.env.TEST_DATABASE_MIGRATION_URL, apiDb = process.env.TEST_DATABASE_API_URL;
const redisUrl = process.env.REDIS_QUEUE_URL;
if (!db || !apiDb || !redisUrl || new URL(db).hostname !== '127.0.0.1' || !/^\/huahuo_test_\w+$/.test(new URL(db).pathname)
    || new URL(db).host !== new URL(apiDb).host || new URL(db).pathname !== new URL(apiDb).pathname
    || new URL(redisUrl).hostname !== '127.0.0.1' || new URL(redisUrl).pathname !== '/15')
  throw Error('ISOLATED_TEST_REQUIRED');
const redis = new Redis(redisUrl);
const migrator = loadTestConfig('migrate', { DATABASE_URL: db });
const root = poolFor(migrator);
const config = loadTestConfig('api-server', {
  ...testJwtEnv, APP_ENV: 'test', DATABASE_URL: apiDb, APP_PUBLIC_BASE_URL: 'http://api.test',
  REDIS_QUEUE_URL: redisUrl, REDIS_CACHE_URL: process.env.REDIS_CACHE_URL,
  APP_TOKEN_SECRET: 'test-jev'.repeat(5), LOG_LEVEL: 'silent', TYPESAFE_API_KEY: 'fixture',
  JEV_MODEL: 'jev-1.14.0', JEV_QUOTA_SCOPE: randomUUID(), JEV_RPS_LIMIT: '100',
  JEV_TPS_LIMIT: '200000', JEV_MAX_IN_FLIGHT: '3',
});
const policy = () => ({ ...config.jev!, scope: randomUUID() });
const payload = { state: ['中文'], questions: { ok: { type: 'noul', instructions: '是否明确？' } } } as const;
const answer = { model: 'jev-1.14.0', answers: { ok: { type: 'noul', noul: 0.9 } }, usage: { input_tokens: 25, output_tokens: 5 } };
const fetchImpl = vi.fn<typeof fetch>(async () => Response.json(answer));
let app: Awaited<ReturnType<typeof buildApiServer>>;
const verify = vi.fn<() => Promise<string | undefined>>(async () => undefined);
beforeAll(async () => {
  await migrate(migrator);
  app = await buildApiServer({ config, jevFetch: fetchImpl, verifyJevWorkload: verify });
  await app.ready();
}, 30000);
afterAll(async () => { redis.disconnect(); await app?.close(); await root.end(); });

it('boots with the model disabled and rejects an authenticated request before transport', async () => {
  const send = vi.fn<typeof fetch>(async () => Response.json(answer));
  const disabled = await buildApiServer({ config: { ...config, jev: undefined }, jevFetch: send });
  try {
    const userId = await insertFixtureUser(root), sessionId = randomUUID();
    await insertFixtureSession(root, userId, sessionId);
    const result = await disabled.inject({ method: 'POST', url: '/internal/v1/jev/evaluate', payload,
      headers: { 'x-huahuo-user-id': userId, 'x-huahuo-session-id': sessionId, 'x-huahuo-auth-method': 'bearer' } });
    expect(result.statusCode).toBe(503);
    expect(result.json().error).toMatchObject({ code: 'JEV_NOT_CONFIGURED', retryable: false });
    expect(send).not.toHaveBeenCalled();
    expect((await disabled.inject({ url: '/health/ready' })).statusCode).toBe(200);
  } finally { await disabled.close(); }
});

it('requires a live scope, validates without coercion, and isolates workload authentication', async () => {
  const userId = await insertFixtureUser(root), sessionId = randomUUID();
  await insertFixtureSession(root, userId, sessionId);
  const headers = { 'x-huahuo-user-id': userId, 'x-huahuo-session-id': sessionId, 'x-huahuo-auth-method': 'bearer' };
  const post = (body: object, identity: Record<string,string> = headers, url = '/internal/v1/jev/evaluate') =>
    app.inject({ method: 'POST', url, headers: identity, payload: body });
  expect((await post(payload, {})).statusCode).toBe(401);
  expect((await post(payload, headers, '/api/v1/jev/evaluate')).statusCode).toBe(404);
  const service = '/internal/v1/jev/service/evaluate';
  expect((await post(payload, { ...headers, 'x-service-key': 'fake' }, service)).statusCode).toBe(403);
  for (const invalid of [{ ...payload, userId }, { ...payload, model: 'other' }, { ...payload, state: 5 },
    { ...payload, questions: { q: { type: 'noul', instructions: 1 } } }])
    expect((await post(invalid)).statusCode).toBe(400);
  const large = await post({ ...payload, state: 'x'.repeat(256 * 1024) });
  expect(large.statusCode).toBe(413);
  expect(large.json().error).toMatchObject({ code: 'JEV_INPUT_TOO_LARGE', retryable: false });
  const broken = await app.inject({ url: '/internal/v1/jev/evaluate', method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' }, payload: '{' });
  expect(broken.statusCode).toBe(400);
  expect(broken.json().error).toMatchObject({ code: 'JEV_INPUT_INVALID', retryable: false });
  expect(fetchImpl).not.toHaveBeenCalled();
  const result = await post(payload);
  expect(result.statusCode, result.body).toBe(200);
  expect(result.headers['cache-control']).toBe('no-store');
  expect(result.json().data).toEqual(await app.jev!.evaluate({ userId, sessionId, traceId: 'jev-test' }, payload));
  expect(JSON.parse(String(fetchImpl.mock.calls[0]![1]!.body)).state).toEqual(['中文']);
  await root.query('UPDATE user_sessions SET revoked_at=now() WHERE id=$1', [sessionId]);
  expect((await post(payload)).statusCode).toBe(401);
  expect(fetchImpl).toHaveBeenCalledTimes(2);
  verify.mockResolvedValueOnce('trusted-service');
  expect((await post(payload, {}, service)).statusCode).toBe(200);
  verify.mockResolvedValueOnce('trusted-service');
  fetchImpl.mockResolvedValueOnce(new Response('sensitive', { status: 401 }));
  const failure = await post(payload, {}, service);
  expect(failure.statusCode).toBe(503);
  expect(failure.json().error).toMatchObject({ code: 'JEV_PROVIDER_AUTH_FAILED', retryable: false });
  expect(failure.body).not.toContain('sensitive');
  verify.mockResolvedValueOnce('trusted-service');
  fetchImpl.mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'retry-after': '60' } }));
  const quota = await post(payload, {}, service);
  expect(quota.statusCode).toBe(429);
  expect(quota.json().error).toMatchObject({ code: 'JEV_RATE_LIMITED', retryable: false });
  verify.mockResolvedValueOnce('trusted-service');
  const busy = await post(payload, {}, service);
  expect(busy.json().error).toMatchObject({ code: 'JEV_QUEUE_BUSY', retryable: false });
  expect(fetchImpl).toHaveBeenCalledTimes(5);
  expect(Object.keys(app.swagger().paths ?? {}).some(path => path.includes('jev'))).toBe(false);
});

it('atomically enforces shared TPS, headroom, per-principal rate and version fences', async () => {
  const cfg = { ...policy(), tps: 1000, principalRps: 1 };
  const limiter = new RedisLimiter(redis, cfg), second = new RedisLimiter(redis, cfg);
  await expect(limiter.take('big', 801)).rejects.toThrow('JEV_REQUEST_OVER_BUDGET');
  const results = await Promise.all(Array.from({ length: 32 }, (_, i) => (i % 2 ? limiter : second).take(String(i), 600, 'a')));
  expect(results.filter(r => r.waitMs === 0)).toHaveLength(1);
  await limiter.finish('0', 600);
  expect((await second.take('larger', 500, 'b')).waitMs).toBeGreaterThan(0);
  await sleep(765);
  expect((await second.take('same', 100, 'a')).waitMs).toBeGreaterThan(0);
  expect((await second.take('other', 100, 'b')).waitMs).toBe(0);
  await expect(new RedisLimiter(redis, { ...cfg, rps: 1 }).take('bad', 100)).rejects.toThrow('JEV_LIMITER_UNAVAILABLE');
  const next = new RedisLimiter(redis, { ...cfg, revision: 2, concurrency: 1 });
  expect((await next.take('new', 100)).waitMs).toBeGreaterThan(0);
  await expect(second.take('old', 100)).rejects.toThrow('JEV_LIMITER_UNAVAILABLE');
  await sleep(1020);
  expect((await next.take('still-held', 100)).waitMs).toBeGreaterThan(0);
  await limiter.finish('other', 100);
  expect((await next.take('ok', 100)).waitMs).toBe(0);
});

it('does not refund rates or double-release, fences lost owners, and accounts for token underestimates', async () => {
  const cfg = { ...policy(), concurrency: 1, timeoutMs: 100 };
  const limiter = new RedisLimiter(redis, cfg);
  expect((await limiter.take('orphan', 100)).waitMs).toBe(0);
  await sleep(50);
  expect((await limiter.take('early', 100)).waitMs).toBeGreaterThan(0);
  await sleep(2100);
  expect((await limiter.take('next', 100)).waitMs).toBe(0);
  await limiter.finish('orphan', 100);
  expect((await limiter.take('early2', 100)).waitMs).toBeGreaterThan(0);
  const finish = await limiter.finish('next', 100, { status: 200, actual: 500, base: 100 });
  expect(finish.tokens).toBe(500);
  await limiter.finish('next', 100, { status: 200, actual: 500, base: 100 });
  expect((await limiter.take('paused', 100)).waitMs).toBeGreaterThan(0);
  await sleep(1020);
  expect((await limiter.take('adjusted', 100)).cost).toBe(500);
  await redis.del('jev:{' + cfg.scope + '}:active');
  await expect(limiter.take('corrupt', 100)).rejects.toThrow('JEV_LIMITER_UNAVAILABLE');
});

it('fails closed when Redis disconnects or loses all shared state', async () => {
  const cfg = policy();
  const connection = redis.duplicate({ enableOfflineQueue: false });
  await once(connection, 'ready');
  const stub = vi.fn(async () => Response.json(answer));
  const client = createJevClient(cfg, connection, { fetchImpl: stub });
  try {
    await client.evaluate(payload);
    await redis.del(...['meta', 'window', 'active'].map(key => 'jev:{' + cfg.scope + '}:' + key));
    await expect(client.evaluate(payload)).rejects.toThrow('JEV_LIMITER_UNAVAILABLE');
    await expect(createJevClient(cfg, redis, { fetchImpl: stub }).evaluate(payload)).rejects.toThrow('JEV_QUEUE_BUSY');
  } finally { connection.disconnect(); }
  await expect(client.evaluate(payload)).rejects.toThrow('JEV_LIMITER_UNAVAILABLE');
  expect(stub).toHaveBeenCalledOnce();
});

it('spaces sub-one RPS across replicas, even after early completion', async () => {
  const cfg = { ...policy(), rps: 0.5 };
  const first = new RedisLimiter(redis, cfg);
  await first.take('one', 100);
  await first.finish('one', 100);
  const next = await new RedisLimiter(redis, cfg).take('two', 100);
  expect(next.waitMs).toBeGreaterThan(2200);
});

it('does not reuse cancelled in-flight slots', async () => {
  const cfg = { ...policy(), concurrency: 1 };
  const controller = new AbortController();
  const stub = vi.fn<typeof fetch>(async (_, init) => {
    controller.abort();
    init?.signal?.throwIfAborted();
    return Response.json(answer);
  });
  const client = createJevClient(cfg, redis, { fetchImpl: stub });
  await expect(client.evaluate(payload, { signal: controller.signal })).rejects.toThrow('JEV_CANCELLED');
  await expect(client.evaluate(payload, { timeoutMs: 90 })).rejects.toThrow('JEV_QUEUE_BUSY');
  expect(stub).toHaveBeenCalledOnce();
});

it.each([429, 529])('shares %i cooldown, retries once and allows only one recovery probe', async status => {
  const cfg = policy();
  const times: number[] = [];
  const stub = vi.fn(async () => {
    times.push(Date.now());
    if (times.length === 1) return new Response(null, { status, headers: { 'Retry-After': '1' } });
    await sleep(100);
    return Response.json(answer);
  });
  const a = createJevClient(cfg, redis, { fetchImpl: stub });
  const b = createJevClient(cfg, redis, { fetchImpl: stub });
  const first = a.evaluate(payload);
  await vi.waitFor(() => expect(stub).toHaveBeenCalledOnce());
  await expect(b.evaluate(payload, { timeoutMs: 100 })).rejects.toThrow('JEV_QUEUE_BUSY');
  await Promise.all([first, b.evaluate(payload)]);
  expect(times).toHaveLength(3);
  expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(990);
  expect(times[2]! - times[1]!).toBeGreaterThanOrEqual(95);
  const overloaded = vi.fn(async () => new Response(null, { status }));
  await expect(createJevClient(policy(), redis, { fetchImpl: overloaded }).evaluate(payload))
    .rejects.toThrow(status === 429 ? 'JEV_RATE_LIMITED' : 'JEV_OVERLOADED');
  expect(overloaded).toHaveBeenCalledTimes(2);
});

it('bounds local queues and cancels waiting and active callers without replaying or reusing uncertain leases', async () => {
  const cfg = { ...policy(), maxQueued: 1, concurrency: 1, timeoutMs: 500 };
  const stub = vi.fn<typeof fetch>(async (_, init) => {
    await sleep(2000, undefined, { signal: init?.signal ?? undefined });
    return Response.json(answer);
  });
  const client = createJevClient(cfg, redis, { fetchImpl: stub });
  const controller = new AbortController();
  const first = expect(client.evaluate(payload)).rejects.toThrow('JEV_TIMEOUT');
  await vi.waitFor(() => expect(stub).toHaveBeenCalledOnce());
  const waiting = expect(client.evaluate(payload, { signal: controller.signal })).rejects.toThrow('JEV_CANCELLED');
  await expect(client.evaluate(payload)).rejects.toThrow('JEV_QUEUE_BUSY');
  controller.abort();
  await Promise.all([first, waiting]);
  await expect(client.evaluate(payload, { timeoutMs: 60 })).rejects.toThrow('JEV_QUEUE_BUSY');
  expect(stub).toHaveBeenCalledOnce();
});

it('shares one rolling budget across two API processes and two Worker processes with distinct keys', async () => {
  const scope = randomUUID(), userId = await insertFixtureUser(root), sessionId = randomUUID();
  await insertFixtureSession(root, userId, sessionId);
  const taskId = randomUUID();
  await root.query(`INSERT INTO tasks(id,user_id,workspace_id,kind,queue,state,trace_id,lease_owner,lease_until,attempt_no)
    VALUES($1,$2,gen_random_uuid(),'demo.digest','indexing','running','jev-test',gen_random_uuid(),now()+interval '1 minute',1)`, [taskId,userId]);
  let active = 0, peak = 0;
  const calls: { at: number; cost: number }[] = [], keys = new Set<string>();
  const admissions = new Map<string, number>();
  const server = createServer(async (req, res) => {
    const at = Date.now();
    peak = Math.max(peak, ++active);
    keys.add(req.headers.authorization!);
    let data = '';
    for await (const chunk of req) data += chunk;
    const { state, questions, model } = JSON.parse(data);
    calls.push({ at, cost: prepare({ state, questions }, model).tokens });
    const window = await redis.zrange('jev:{' + scope + '}:window', 0, -1, 'WITHSCORES');
    for (let i = 0; i < window.length; i += 2) admissions.set(window[i]!, Number(window[i + 1]));
    await sleep(540);
    active--;
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(answer));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('NO_PORT');
  const children = ['api-server','worker','api-server','worker'].map(role => fork(
    new URL('./jev-process.ts', import.meta.url),
    [role, 'http://127.0.0.1:' + address.port, scope, userId, sessionId, taskId],
    { execArgv: ['--import', 'tsx'], env: { ...process.env, NODE_OPTIONS: '' } }));
  try {
    const exits = children.map(child => once(child, 'exit').then(([code]) => code));
    await Promise.all(children.map(async (child, i) => {
      const outcome = await Promise.race([once(child, 'message').then(([message]) => message), exits[i]]);
      expect(outcome).toBe('ready');
    }));
    children.forEach(child => child.send('start'));
    expect(await Promise.all(exits)).toEqual([0,0,0,0]);
    expect(peak).toBe(2);
    expect(keys.size).toBe(4);
    expect(calls).toHaveLength(12);
    const grants = Array.from(admissions, ([id, at]) => ({ cost: Number(id.split(':')[0]), at })).sort((a,b) => a.at-b.at);
    expect(grants).toHaveLength(12);
    for (const [i, grant] of grants.entries()) {
      const rolling = grants.filter(x => x.at > grant.at - 1000 && x.at <= grant.at);
      expect(rolling.length).toBeLessThanOrEqual(4);
      expect(rolling.reduce((sum, x) => sum + x.cost, 0)).toBeLessThanOrEqual(1600);
      const previous = grants[i - 1];
      if (previous) expect(grant.at - previous.at).toBeGreaterThanOrEqual(Math.max(250, 1000 * previous.cost / 1600));
    }
    for (const [i, call] of calls.entries()) {
      // Allow 25 ms loopback/connection setup skew relative to Redis admission.
      const window = calls.filter(x => x.at > call.at - 975 && x.at <= call.at);
      expect(window.length).toBeLessThanOrEqual(4);
      expect(window.reduce((sum, x) => sum + x.cost, 0)).toBeLessThanOrEqual(1600);
      if (i) expect(call.at - calls[i - 1]!.at).toBeGreaterThanOrEqual(225);
    }
  } finally {
    children.forEach(child => { if (child.exitCode === null) child.kill(); });
    server.closeAllConnections();
    server.close();
    await root.query("UPDATE tasks SET state='cancelled',lease_owner=NULL,lease_until=NULL WHERE id=$1", [taskId]);
  }
}, 30000);

it('rejects duplicate live grants without corrupting counters for the next caller', async () => {
  const limiter = new RedisLimiter(redis, policy());
  await limiter.take('same', 100);
  await sleep(30);
  await expect(limiter.take('same', 100)).rejects.toThrow('JEV_LIMITER_UNAVAILABLE');
  expect(await limiter.finish('same', 100)).toMatchObject({ active: 0, requests: 1 });
  expect(await limiter.take('next', 100)).toMatchObject({ waitMs: 0, active: 1 });
});

it('checks the live session again after a provider rejection before retrying', async () => {
  const userId = await insertFixtureUser(root), sessionId = randomUUID();
  await insertFixtureSession(root, userId, sessionId);
  const stub = vi.fn(async () => {
    await root.query('UPDATE user_sessions SET revoked_at=now() WHERE id=$1', [sessionId]);
    return new Response(null, { status: 429 });
  });
  const cfg = { ...policy(), concurrency: 1 };
  const service = new JevService(root, createJevClient(cfg, redis, { fetchImpl: stub }));
  await expect(service.evaluate({ userId, sessionId, traceId: 'revoke' }, payload)).rejects.toMatchObject({ code: 'AUTH_SESSION_EXPIRED' });
  expect(stub).toHaveBeenCalledOnce();
  expect(await redis.zcard('jev:{' + cfg.scope + '}:active')).toBe(0);
});

it('stops a worker retry if its task is cancelled while the first attempt is in flight', async () => {
  const id = randomUUID(), owner = randomUUID();
  const userId = await insertFixtureUser(root);
  const { rows: [task] } = await root.query(`INSERT INTO tasks(id,user_id,workspace_id,kind,queue,state,trace_id,lease_owner,lease_until,attempt_no)
    VALUES($1,$3,gen_random_uuid(),'demo.digest','indexing','running','jev-test',$2,now()+interval '1 minute',1) RETURNING *`, [id, owner, userId]);
  const stub = vi.fn(async () => {
    await root.query("UPDATE tasks SET state='cancel_requested',cancel_requested_at=now(),version=version+1 WHERE id=$1", [id]);
    return new Response(null, { status: 529 });
  });
  const service = new JevService(root, createJevClient(policy(), redis, { fetchImpl: stub }));
  await expect(service.evaluateTask({ task, version: task.version, owner, attempt: 1 }, payload))
    .rejects.toMatchObject({ code: 'TASK_LEASE_LOST' });
  expect(stub).toHaveBeenCalledOnce();
});

it('blocks stale retry feedback and recovers from bad calibration on a newer quota revision', async () => {
  const cfg = { ...policy(), tps: 1000 };
  const limiter = new RedisLimiter(redis, cfg);
  await limiter.take('completed', 100);
  await limiter.finish('completed', 100, { status: 200, actual: 1000, base: 100 });
  await expect(limiter.finish('completed', 100, { status: 429 })).rejects.toThrow('JEV_LIMITER_UNAVAILABLE');
  await expect(limiter.take('blocked', 100)).rejects.toThrow('JEV_REQUEST_OVER_BUDGET');
  const next = new RedisLimiter(redis, { ...cfg, revision: cfg.revision + 1 });
  expect((await next.take('new', 100)).waitMs).toBeGreaterThan(0);
  // The shared Redis clock is authoritative. A host timer can elapse before
  // Redis has advanced its full window, especially on a loaded runner.
  await vi.waitFor(async () => {
    expect(await next.take('recovered', 100)).toMatchObject({ kind: 'granted', cost: 100 });
  }, { timeout: 4000, interval: 50 });
});

it('retains the only slot across replicas when a loopback 200 response disconnects mid-body', async () => {
  const cfg = { ...policy(), concurrency: 1 };
  let requests = 0;
  const server = createServer((req, res) => {
    requests++;
    req.resume();
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '1024' });
    res.write('{"answers":', () => setTimeout(() => res.destroy(), 30));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('NO_PORT');
    const transport: typeof fetch = (_, init) => fetch('http://127.0.0.1:' + address.port, init);
    const replica = () => createJevClient(cfg, redis, { fetchImpl: transport });
    await expect(replica().evaluate(payload)).rejects.toThrow('JEV_NETWORK_ERROR');
    expect(await redis.zcard('jev:{' + cfg.scope + '}:active')).toBe(1);
    await expect(replica().evaluate(payload, { timeoutMs: 90 })).rejects.toThrow('JEV_QUEUE_BUSY');
    expect(requests).toBe(1);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
