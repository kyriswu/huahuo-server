import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { buildApiServer } from '../../src/apps/api-server.js';
import { migrate } from '../../src/db/migrate.js';
import { poolFor } from '../../src/plugins/dependencies.js';
import { createJevClient, JevError } from '../../src/lib/jev/index.js';
import { createJevService } from '../../src/modules/jev/service.js';
import { TaskEngine } from '../../src/modules/tasks/engine.js';
import type { TaskRow } from '../../src/modules/tasks/model.js';
import { insertFixtureSession, insertFixtureUser, testJwtEnv } from './jwt-fixture.js';
import { loadTestConfig } from '../sms-fixture.js';

const db = process.env.TEST_DATABASE_MIGRATION_URL, apiDb = process.env.TEST_DATABASE_API_URL;
const workerDb = process.env.TEST_DATABASE_WORKER_URL;
const redisUrl = process.env.REDIS_QUEUE_URL;
if (!db || !apiDb || !workerDb || !redisUrl || new URL(db).hostname !== '127.0.0.1' || !/^\/huahuo_test_\w+$/.test(new URL(db).pathname)
    || new URL(db).host !== new URL(apiDb).host || new URL(db).pathname !== new URL(apiDb).pathname
    || new URL(db).host !== new URL(workerDb).host || new URL(db).pathname !== new URL(workerDb).pathname
    || new URL(redisUrl).hostname !== '127.0.0.1' || new URL(redisUrl).pathname !== '/15')
  throw Error('ISOLATED_TEST_REQUIRED');
const redis = new Redis(redisUrl);
const migrator = loadTestConfig('migrate', { DATABASE_URL: db });
const root = poolFor(migrator);
const jevEnv = {
  ...testJwtEnv, APP_ENV: 'test', APP_PUBLIC_BASE_URL: 'http://api.test',
  REDIS_QUEUE_URL: redisUrl, REDIS_CACHE_URL: process.env.REDIS_CACHE_URL,
  APP_TOKEN_SECRET: 'test-jev'.repeat(5), LOG_LEVEL: 'silent', TYPESAFE_API_KEY: 'fixture',
  JEV_MODEL: 'jev-1.14.0',
};
const config = loadTestConfig('api-server', { ...jevEnv, DATABASE_URL: apiDb });
const workerConfig = loadTestConfig('worker', { ...jevEnv, DATABASE_URL: workerDb });
const workerPool = poolFor(workerConfig);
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
afterAll(async () => { redis.disconnect(); await app?.close(); await workerPool.end(); await root.end(); });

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
  fetchImpl.mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'retry-after': '60' } }));
  const quota = await post(payload);
  expect(quota.statusCode).toBe(429);
  expect(quota.headers['retry-after']).toBe('60');
  expect(quota.json().error).toMatchObject({ code: 'JEV_RATE_LIMITED', retryable: true });
  expect(fetchImpl).toHaveBeenCalledTimes(3);
  await root.query('UPDATE user_sessions SET revoked_at=now() WHERE id=$1', [sessionId]);
  expect((await post(payload)).statusCode).toBe(401);
  expect(fetchImpl).toHaveBeenCalledTimes(3);
  verify.mockResolvedValueOnce('trusted-service');
  expect((await post(payload, {}, service)).statusCode).toBe(200);
  verify.mockResolvedValueOnce('trusted-service');
  fetchImpl.mockResolvedValueOnce(new Response('sensitive', { status: 401 }));
  const failure = await post(payload, {}, service);
  expect(failure.statusCode).toBe(503);
  expect(failure.json().error).toMatchObject({ code: 'JEV_PROVIDER_AUTH_FAILED', retryable: false });
  expect(failure.body).not.toContain('sensitive');
  verify.mockResolvedValueOnce('trusted-service');
  fetchImpl.mockResolvedValueOnce(new Response(null, { status: 529, headers: { 'retry-after': '0.5' } }));
  const overloaded = await post(payload, {}, service);
  expect(overloaded.statusCode).toBe(503);
  expect(overloaded.headers['retry-after']).toBe('1');
  expect(overloaded.json().error).toMatchObject({ code: 'JEV_OVERLOADED', retryable: true });
  expect(fetchImpl).toHaveBeenCalledTimes(6);
  verify.mockResolvedValueOnce('trusted-service');
  expect((await post(payload, {}, service)).statusCode).toBe(200);
  expect(fetchImpl).toHaveBeenCalledTimes(7);
  expect(Object.keys(app.swagger().paths ?? {}).some(path => path.includes('jev'))).toBe(false);
});

it('returns a provider rejection and checks the live session again on a caller-initiated retry', async () => {
  const userId = await insertFixtureUser(root), sessionId = randomUUID();
  await insertFixtureSession(root, userId, sessionId);
  const scope = { userId, sessionId, traceId: 'revoke' };
  const before = fetchImpl.mock.calls.length;
  fetchImpl.mockImplementationOnce(async () => {
    await root.query('UPDATE user_sessions SET revoked_at=now() WHERE id=$1', [sessionId]);
    return new Response(null, { status: 429 });
  });
  await expect(app.jev!.evaluate(scope, payload)).rejects.toMatchObject({ code: 'JEV_RATE_LIMITED', retryable: true });
  await expect(app.jev!.evaluate(scope, payload)).rejects.toMatchObject({ code: 'AUTH_SESSION_EXPIRED' });
  expect(fetchImpl).toHaveBeenCalledTimes(before + 1);
});

it('calls Jev from a worker with a valid lease and denies a caller retry after cancellation', async () => {
  const id = randomUUID(), owner = randomUUID();
  const userId = await insertFixtureUser(root);
  const { rows: [task] } = await root.query<TaskRow>(`INSERT INTO tasks(id,user_id,workspace_id,kind,queue,state,trace_id,lease_owner,lease_until,attempt_no)
    VALUES($1,$3,gen_random_uuid(),'demo.digest','indexing','running','jev-test',$2,now()+interval '1 minute',1) RETURNING *`, [id, owner, userId]);
  if (!task) throw Error('TEST_TASK_REQUIRED');
  const attempt = { task, version: task.version, owner, attempt: 1 };
  const stub = vi.fn<typeof fetch>(async () => Response.json(answer));
  const service = createJevService(workerPool, workerConfig, app.log, stub);
  await expect(service.evaluateTask({ ...attempt, owner: randomUUID() }, payload))
    .rejects.toMatchObject({ code: 'TASK_LEASE_LOST' });
  expect(stub).not.toHaveBeenCalled();
  expect(await service.evaluateTask(attempt, payload)).toMatchObject({
    answers: { ok: { type: 'noul', noul: 0.9 } },
  });
  stub.mockImplementationOnce(async () => {
    await root.query("UPDATE tasks SET state='cancel_requested',cancel_requested_at=now(),version=version+1 WHERE id=$1", [id]);
    return new Response(null, { status: 529, headers: { 'Retry-After': '5' } });
  });
  await expect(service.evaluateTask(attempt, payload))
    .rejects.toMatchObject({ code: 'JEV_OVERLOADED', retryable: true, retryAfterMs: 5000 });
  await expect(service.evaluateTask(attempt, payload)).rejects.toMatchObject({ code: 'TASK_LEASE_LOST' });
  expect(stub).toHaveBeenCalledTimes(2);
});

it('returns an uncertain network failure on a loopback 200 response that disconnects mid-body', async () => {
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
    const client = createJevClient(config.jev!, { fetchImpl: transport });
    await expect(client.evaluate(payload)).rejects.toMatchObject({ code: 'JEV_NETWORK_ERROR', retryable: false });
    expect(requests).toBe(1);
    await expect(client.evaluate(payload)).rejects.toMatchObject({ code: 'JEV_NETWORK_ERROR', retryable: false });
    expect(requests).toBe(2);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

it('uses the existing task retry schedule for an upstream Retry-After hint', async () => {
  const taskId = randomUUID(), userId = await insertFixtureUser(root);
  await root.query(`INSERT INTO tasks(id,user_id,workspace_id,kind,queue,state,trace_id)
    VALUES($1,$2,gen_random_uuid(),'demo.digest','indexing','queued','jev-retry')`, [taskId, userId]);
  const engine = new TaskEngine(workerPool);
  const attempt = await engine.claim(taskId, randomUUID(), 'indexing');
  if (!attempt) throw Error('TEST_TASK_REQUIRED');
  const stub = vi.fn<typeof fetch>(async () => new Response(null, { status: 429, headers: { 'Retry-After': '30' } }));
  const service = createJevService(workerPool, workerConfig, app.log, stub);
  const error: unknown = await service.evaluateTask(attempt, payload).catch(error => error);
  if (!(error instanceof JevError)) throw Error('EXPECTED_JEV_ERROR');
  expect(await engine.fail(attempt, error.code, error.retryable, error.retryAfterMs)).toBe(true);
  const { rows: [scheduled] } = await root.query<{ state: string; available_at: Date; outbox_at: Date; remaining_ms: number }>(`
    SELECT t.state,t.available_at,o.available_at AS outbox_at,
           extract(epoch FROM t.available_at-clock_timestamp())::float8*1000 AS remaining_ms
    FROM tasks t JOIN task_outbox o ON o.task_id=t.id AND o.status='pending' WHERE t.id=$1`, [taskId]);
  expect(scheduled?.state).toBe('retry_scheduled');
  expect(scheduled?.remaining_ms).toBeGreaterThan(25_000);
  expect(scheduled?.outbox_at).toEqual(scheduled?.available_at);
  expect(await engine.claim(taskId, randomUUID(), 'indexing')).toBeNull();
  expect(stub).toHaveBeenCalledOnce();
});

it('leaves no Jev coordination keys in the isolated Redis', async () => {
  expect(await redis.keys('jev:*')).toEqual([]);
});
