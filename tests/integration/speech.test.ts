import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { buildApiServer } from '../../src/apps/api-server.js';
import { migrate } from '../../src/db/migrate.js';
import { poolFor } from '../../src/plugins/dependencies.js';
import { loadTestConfig } from '../sms-fixture.js';
import { insertFixtureSession, insertFixtureUser, testJwtEnv } from './jwt-fixture.js';
import { SpeechCredentialCache } from '../../src/modules/speech/cache.js';
import { speechCredentialsPath } from '../../src/modules/speech/routes.js';
import { type SpeechCredentialIssuer } from '../../src/integrations/tencent-sts.js';
import { DomainError } from '../../src/lib/domain-error.js';

const db = process.env.TEST_DATABASE_MIGRATION_URL;
const redisUrl = process.env.REDIS_CACHE_URL;
if (!db || new URL(db).hostname !== '127.0.0.1' || !/^\/huahuo_test_[a-z0-9_]+$/u.test(new URL(db).pathname)
  || !redisUrl || new URL(redisUrl).hostname !== '127.0.0.1' || Number(new URL(redisUrl).pathname.slice(1)) < 10) {
  throw new Error('ISOLATED_TEST_DEPENDENCIES_REQUIRED');
}
const migrator = loadTestConfig('migrate', { DATABASE_URL: db });
const root = poolFor(migrator);
const redis = new Redis(redisUrl);
const speech = { appId: '1250000001', secretId: 'fixture-id', secretKey: 'fixture-secret' };
const fresh = () => ({ appId: speech.appId, tmpSecretId: randomUUID(), tmpSecretKey: 'temporary-fixture-secret', token: 'temporary-fixture-token',
  expiresAt: Math.floor(Date.now() / 1000) + 1800 });
const issue = vi.fn<SpeechCredentialIssuer['issue']>(async () => ({ credentials: fresh() }));
const prefix = 'speech-' + randomUUID();
const environment = { ...testJwtEnv, APP_ENV: 'test', LOG_LEVEL: 'silent', REDIS_KEY_PREFIX: prefix,
  REDIS_QUEUE_URL: process.env.REDIS_QUEUE_URL, REDIS_CACHE_URL: redisUrl, APP_TOKEN_SECRET: 'a'.repeat(32),
  APP_PUBLIC_BASE_URL: 'http://localhost:3000', DATABASE_URL: process.env.TEST_DATABASE_API_URL,
  TENCENT_ASR_ENABLED: 'true', TENCENT_ASR_APP_ID: speech.appId,
  TENCENT_ASR_SECRET_ID: speech.secretId, TENCENT_ASR_SECRET_KEY: speech.secretKey };
let first: Awaited<ReturnType<typeof buildApiServer>>;
let second: Awaited<ReturnType<typeof buildApiServer>>;
let disabled: Awaited<ReturnType<typeof buildApiServer>>;
beforeAll(async () => {
  await migrate(migrator);
  first = await buildApiServer({ config: loadTestConfig('api-server', environment), speechIssuer: { issue } });
  second = await buildApiServer({ config: loadTestConfig('api-server', environment), speechIssuer: { issue } });
  disabled = await buildApiServer({ config: loadTestConfig('api-server', { ...environment, TENCENT_ASR_ENABLED: 'false' }) });
  await Promise.all([first.ready(), second.ready(), disabled.ready()]);
}, 60_000);
afterAll(async () => {
  await Promise.all([first?.close(), second?.close(), disabled?.close()]);
  redis.disconnect();
  await root.end();
});
async function account(userId = randomUUID(), createUser = true) {
  if (createUser) await insertFixtureUser(root, userId);
  const sessionId = randomUUID();
  await insertFixtureSession(root, userId, sessionId, randomUUID());
  const scope = { userId, sessionId, traceId: randomUUID(), authMethod: 'bearer' as const };
  const headers = { 'x-huahuo-user-id': userId, 'x-huahuo-session-id': sessionId, 'x-huahuo-auth-method': 'bearer' };
  return { scope, request: (app = first) => app.inject({ method: 'POST', url: speechCredentialsPath, headers }) };
}

it('authenticates before issuing, including when disabled or a cache entry exists', async () => {
  const before = issue.mock.calls.length;
  expect((await first.inject({ method: 'POST', url: speechCredentialsPath })).statusCode).toBe(401);
  const user = await account();
  expect((await user.request(disabled)).json().error.code).toBe('SPEECH_NOT_CONFIGURED');
  expect(issue.mock.calls.length).toBe(before);
  expect((await user.request()).statusCode).toBe(200);
  await root.query('UPDATE user_sessions SET revoked_at=now() WHERE id=$1', [user.scope.sessionId]);
  expect((await user.request()).statusCode).toBe(401);
  expect(issue.mock.calls.length).toBe(before + 1);
});

it('coalesces concurrent requests across API instances and gives cached results a bounded TTL', async () => {
  const user = await account(), before = issue.mock.calls.length;
  const responses = await Promise.all(Array.from({ length: 8 }, (_, i) => user.request(i % 2 ? first : second)));
  expect(responses.map(r => r.statusCode)).toEqual(Array(8).fill(200));
  expect(new Set(responses.map(r => r.json().data.tmpSecretId)).size).toBe(1);
  expect(issue.mock.calls.length).toBe(before + 1);
  const keys = await redis.keys(`${prefix}:test:speech:realtime:v1:*:${user.scope.userId}:${user.scope.sessionId}`);
  expect(keys).toHaveLength(1);
  const ttl = await redis.pttl(keys[0]!);
  expect(ttl).toBeGreaterThan(1_700_000);
  expect(ttl).toBeLessThanOrEqual(1_800_000);
});

it('isolates users, sessions and refreshes near-expiry credentials', async () => {
  const a = await account(), b = await account(), c = await account(a.scope.userId, false);
  const ids = [];
  for (const user of [a, b, c]) ids.push((await user.request()).json().data.tmpSecretId);
  expect(new Set(ids).size).toBe(3);
  const [key] = await redis.keys(`${prefix}:test:speech:realtime:v1:*:${a.scope.userId}:${a.scope.sessionId}`);
  const cached = JSON.parse((await redis.get(key!))!);
  await redis.set(key!, JSON.stringify({ ...cached, expiresAt: Math.floor(Date.now() / 1000) + 299 }), 'EX', 299);
  expect((await a.request()).json().data.tmpSecretId).not.toBe(ids[0]);
});

it('blocks cached credentials for a disabled user and a mismatched user/session', async () => {
  const a = await account(), b = await account();
  expect((await a.request()).statusCode).toBe(200);
  await root.query("UPDATE users SET status='suspended' WHERE id=$1", [a.scope.userId]);
  expect((await a.request()).statusCode).toBe(401);
  const response = await first.inject({ method: 'POST', url: speechCredentialsPath, headers: {
    'x-huahuo-user-id': b.scope.userId, 'x-huahuo-session-id': a.scope.sessionId, 'x-huahuo-auth-method': 'bearer',
  } });
  expect(response.statusCode).toBe(401);
});

it('rechecks authorization after STS issuance when the session is revoked in flight', async () => {
  const user = await account();
  issue.mockImplementationOnce(async () => {
    await root.query('UPDATE user_sessions SET revoked_at=now() WHERE id=$1', [user.scope.sessionId]);
    return { credentials: fresh() };
  });
  expect((await user.request()).statusCode).toBe(401);
});

it.each(['access', 'session'] as const)('rejects an expired %s even with cached credentials', async kind => {
  const user = await account();
  expect((await user.request()).statusCode).toBe(200);
  await root.query(kind === 'access'
    ? "UPDATE user_sessions SET access_expires_at=now()-interval '1 second' WHERE id=$1"
    : "UPDATE user_sessions SET access_expires_at=now()-interval '2 seconds',expires_at=now()-interval '1 second' WHERE id=$1",
  [user.scope.sessionId]);
  const before = issue.mock.calls.length;
  expect((await user.request()).json().error.code).toBe('AUTH_SESSION_EXPIRED');
  expect(issue.mock.calls.length).toBe(before);
});

it('replaces malformed cache contents and rejects incomplete provider credentials', async () => {
  const user = await account();
  expect((await user.request()).statusCode).toBe(200);
  const [key] = await redis.keys(`${prefix}:test:speech:realtime:v1:*:${user.scope.userId}:${user.scope.sessionId}`);
  await redis.set(key!, '{invalid', 'EX', 60);
  expect((await user.request()).statusCode).toBe(200);
  await redis.del(key!);
  issue.mockResolvedValueOnce({ credentials: { ...fresh(), token: '' } });
  expect((await user.request()).json().error.code).toBe('SPEECH_PROVIDER_UNAVAILABLE');
  expect(await redis.get(key!)).toBeNull();
});

it('limits repeated cache reads per session', async () => {
  const user = await account();
  for (let i = 0; i < 10; i++) expect((await user.request()).statusCode).toBe(200);
  const denied = await user.request();
  expect(denied.statusCode).toBe(429);
  expect(denied.json().error.code).toBe('SPEECH_RATE_LIMITED');
  expect(denied.headers['retry-after']).toBe('60');
});

it('fails safely on STS errors and releases the distributed lock for a later retry', async () => {
  const user = await account();
  issue.mockRejectedValueOnce(new DomainError(503, 'SPEECH_PROVIDER_UNAVAILABLE'));
  expect((await user.request()).json().error.code).toBe('SPEECH_PROVIDER_UNAVAILABLE');
  expect((await user.request()).statusCode).toBe(200);
});

it('does not publish or return credentials after losing its issuance lock', async () => {
  const user = await account();
  issue.mockImplementationOnce(async () => {
    const [key] = await redis.keys(`${prefix}:test:speech:realtime:v1:*:${user.scope.userId}:${user.scope.sessionId}:lock`);
    await redis.set(key!, 'other-owner', 'PX', 1000);
    return { credentials: fresh() };
  });
  expect((await user.request()).json().error.code).toBe('SPEECH_CREDENTIALS_UNAVAILABLE');
});

it('isolates environment and issuer keys', async () => {
  const user = await account();
  const ownPrefix = 'speech-isolation-' + randomUUID();
  const issuer = { issue: vi.fn(async () => ({ credentials: fresh() })) };
  const cache = new SpeechCredentialCache(redis, speech, ownPrefix, issuer, () => undefined);
  const original = await cache.get(user.scope);
  const other = new SpeechCredentialCache(redis, speech, ownPrefix + '-other', issuer, () => undefined);
  expect((await other.get(user.scope)).tmpSecretId).not.toBe(original.tmpSecretId);
  const rotated = new SpeechCredentialCache(redis, { ...speech, secretKey: 'rotated' }, ownPrefix, issuer, () => undefined);
  expect((await rotated.get(user.scope)).tmpSecretId).not.toBe(original.tmpSecretId);
});

it.each(['user', 'global', 'issuance'] as const)('enforces the %s limit without sending another STS request', async kind => {
  const user = await account();
  const ownPrefix = 'speech-limit-' + randomUUID();
  const issuer = { issue: vi.fn(async () => ({ credentials: fresh() })) };
  const cache = new SpeechCredentialCache(redis, speech, ownPrefix, issuer, () => undefined);
  await cache.get(user.scope);
  const [credentialKey] = await redis.keys(`${ownPrefix}:speech:realtime:v1:*:${user.scope.userId}:${user.scope.sessionId}`);
  const base = credentialKey!.split(':' + user.scope.userId)[0]!;
  const [key, limit] = kind === 'user' ? [`${base}:user:${user.scope.userId}:requests`, 20]
    : kind === 'global' ? [`${base}:requests`, 600] : [`${base}:issues`, 60];
  await redis.set(key!, limit!, 'EX', 60);
  if (kind === 'issuance') await redis.del(credentialKey!);
  const ttl = await redis.pttl(key!);
  await expect(cache.get(user.scope)).rejects.toMatchObject({ code: 'SPEECH_RATE_LIMITED' });
  expect(issuer.issue).toHaveBeenCalledTimes(1);
  expect(await redis.pttl(key!)).toBeLessThanOrEqual(ttl);
});

it('fails closed on Redis loss without issuing credentials', async () => {
  const user = await account();
  const issuer = { issue: vi.fn(async () => ({ credentials: fresh() })) };
  const disconnected = new Redis(redisUrl!, { lazyConnect: true, enableOfflineQueue: false });
  disconnected.on('error', () => undefined);
  disconnected.disconnect();
  const unavailable = new SpeechCredentialCache(disconnected, speech, 'speech-failure-' + randomUUID(), issuer, () => undefined);
  await expect(unavailable.get(user.scope)).rejects.toMatchObject({ code: 'SPEECH_CREDENTIALS_UNAVAILABLE' });
  expect(issuer.issue).not.toHaveBeenCalled();
});
