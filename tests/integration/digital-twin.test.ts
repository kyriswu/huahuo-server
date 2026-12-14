import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { buildApiServer } from '../../src/apps/api-server.js';
import { migrate } from '../../src/db/migrate.js';
import { poolFor } from '../../src/plugins/dependencies.js';
import { loadTestConfig } from '../sms-fixture.js';
import { insertFixtureSession, insertFixtureUser, testJwtEnv } from './jwt-fixture.js';

const db = process.env.TEST_DATABASE_MIGRATION_URL;
const apiDb = process.env.TEST_DATABASE_API_URL;
if (!db || !apiDb || new URL(db).hostname !== '127.0.0.1' || !/^\/huahuo_test_[a-z0-9_]+$/u.test(new URL(db).pathname)
    || new URL(db).host !== new URL(apiDb).host || new URL(db).pathname !== new URL(apiDb).pathname)
  throw new Error('ISOLATED_TEST_DB_REQUIRED');
const migrator = loadTestConfig('migrate', { DATABASE_URL: db });
const root = poolFor(migrator);
let app: Awaited<ReturnType<typeof buildApiServer>>;
beforeAll(async () => {
  await migrate(migrator);
  app = await buildApiServer({ config: loadTestConfig('api-server', {
    ...testJwtEnv, APP_ENV: 'test', LOG_LEVEL: 'error', DATABASE_URL: apiDb,
    REDIS_KEY_PREFIX: 'twin-' + randomUUID(), REDIS_QUEUE_URL: process.env.REDIS_QUEUE_URL,
    REDIS_CACHE_URL: process.env.REDIS_CACHE_URL, APP_TOKEN_SECRET: 'twin-fixture'.repeat(4),
    APP_PUBLIC_BASE_URL: 'http://api.test',
  }) });
});
afterAll(async () => { await app?.close(); await root.end(); });

async function user() {
  const userId = await insertFixtureUser(root), sessionId = randomUUID();
  await insertFixtureSession(root, userId, sessionId);
  return { 'x-huahuo-user-id': userId, 'x-huahuo-session-id': sessionId, 'x-huahuo-auth-method': 'bearer' };
}
const post = (headers: Record<string,string>, action: string, payload: object) =>
  app.inject({ method: 'POST', url: '/internal/v1/digital-twin/' + action, headers, payload });
const position = { dimension: 'deep_positioning', markdown: '# 我的定位\n\n幼儿阅读', sourceThreadId: 'thread-一' };
const style = { dimension: 'language_style', markdown: '# 我的表达\n\n简练', sourceThreadId: 'thread-二' };

it('keeps concurrent saves in one indexed row, with independent versions, retries and per-user reads', async () => {
  const alice = await user(), bob = await user();
  const read = async (dimension: string, headers = alice) => {
    const response = await post(headers, 'read', { dimension });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    return response.json().data.document;
  };
  expect(await read(position.dimension)).toBeNull();
  const save = async (payload: typeof position) => {
    const response = await post(alice, 'save', payload);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().data).not.toHaveProperty('markdown');
    return response.json().data;
  };
  const [first] = await Promise.all([save(position), save(style)]);
  expect(first).toMatchObject({ version: 1, updatedAt: expect.any(String) });
  expect(await save(position)).toEqual(first);
  const revision = { ...position, markdown: '# 修订稿', sourceThreadId: 'new-thread' };
  expect(await save(revision)).toMatchObject({ version: 2 });
  expect(await read(position.dimension)).toMatchObject({ markdown: revision.markdown, sourceThreadId: revision.sourceThreadId, version: 2 });
  expect(await read(style.dimension)).toMatchObject({ markdown: style.markdown, version: 1 });
  expect(await read(position.dimension, bob)).toBeNull();
  const ids = [alice['x-huahuo-user-id'], bob['x-huahuo-user-id']];
  expect((await root.query('SELECT user_id FROM user_digital_twins WHERE user_id=ANY($1)', [ids])).rows)
    .toEqual([{ user_id: ids[0] }]);
  expect((await root.query("SELECT 1 FROM pg_constraint WHERE contype='f' AND connamespace='public'::regnamespace")).rowCount).toBe(0);
  expect((await root.query("SELECT 1 FROM pg_index WHERE indrelid='user_digital_twins'::regclass AND indisprimary AND indisvalid")).rowCount).toBe(1);
  expect((await root.query('DELETE FROM user_digital_twins WHERE user_id=$1', [ids[0]])).rowCount).toBe(1);
  expect(await read(position.dimension)).toBeNull();
});

it('requires a live matching session, rejects injected owners, blank documents and unknown dimensions', async () => {
  const alice = await user(), bob = await user();
  for (const action of ['read', 'save']) {
    const payload = action === 'save' ? position : { dimension: position.dimension };
    for (const headers of [{}, { ...alice, 'x-huahuo-user-id': bob['x-huahuo-user-id'] }])
      expect((await post(headers, action, payload)).statusCode).toBe(401);
    for (const extra of [{ userId: bob['x-huahuo-user-id'] }, { dimension: 'unknown' }])
      expect((await post(alice, action, { ...payload, ...extra })).statusCode).toBe(400);
  }
  expect((await post(alice, 'save', { ...position, markdown: '  ' })).statusCode).toBe(400);
  await root.query('UPDATE user_sessions SET revoked_at=now() WHERE id=$1', [alice['x-huahuo-session-id']]);
  expect((await post(alice, 'save', position)).statusCode).toBe(401);
});
