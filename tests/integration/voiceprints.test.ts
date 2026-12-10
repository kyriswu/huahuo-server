import { createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { buildApiServer } from '../../src/apps/api-server.js';
import { createTaskWorkers } from '../../src/apps/worker.js';
import { migrate } from '../../src/db/migrate.js';
import * as storagePorts from '../../src/modules/storage/port.js';
import { QueuePublisher } from '../../src/modules/tasks/publisher.js';
import { TaskScheduler } from '../../src/modules/tasks/scheduler.js';
import { poolFor } from '../../src/plugins/dependencies.js';
import { loadTestConfig } from '../sms-fixture.js';
import { MockOssStorageAdapter } from '../support/oss-upload.js';
import { fixtureScopeHeaders, insertFixtureSession, insertFixtureUser, testJwtEnv } from './jwt-fixture.js';

const db = process.env.TEST_DATABASE_MIGRATION_URL;
const redis = process.env.REDIS_QUEUE_URL;
if (!db || new URL(db).hostname !== '127.0.0.1' || !/^\/huahuo_test_[a-z0-9_]+$/u.test(new URL(db).pathname)
  || !redis || new URL(redis).hostname !== '127.0.0.1' || Number(new URL(redis).pathname.slice(1)) < 10) {
  throw new Error('ISOLATED_TEST_DB_AND_REDIS_REQUIRED');
}
const migrator = loadTestConfig('migrate', { DATABASE_URL: db });
const root = poolFor(migrator);
const key = randomBytes(32);
const base = '/api/v1/voiceprints';
const modelId = 'fixture-model';
let api: Awaited<ReturnType<typeof buildApiServer>>;
let workers: ReturnType<typeof createTaskWorkers>;
let workerPool: ReturnType<typeof poolFor>;
let schedulerPool: ReturnType<typeof poolFor>;
let publisher: QueuePublisher;
let scheduler: TaskScheduler;
let directory: string;
let oss: MockOssStorageAdapter;
let restoreStorage: (() => void) | undefined;
const provider = createServer((request, response) => {
  const chunks: Buffer[] = [];
  request.on('data', (chunk: Buffer) => chunks.push(chunk));
  request.on('end', () => {
    const body = Buffer.concat(chunks).toString();
    const audio = body.includes('fixture-sample');
    if (request.url !== '/v1/embeddings' || request.headers.authorization !== 'Bearer fixture-voiceprint-token'
      || !body.includes('name="audio"') || !audio) {
      response.writeHead(400).end();
    } else if (body.includes('bad-fixture-sample')) {
      response.writeHead(422).end();
    } else {
      const axis = body.includes('second-fixture-sample') ? 1 : 0;
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        modelId, dimension: 192, vector: Array.from({ length: 192 }, (_, i) => Number(i === axis)),
        durationMs: 12_000, speechMs: 7000,
      }));
    }
  });
});

beforeAll(async () => {
  await migrate(migrator);
  await new Promise<void>(resolve => provider.listen(0, '127.0.0.1', resolve));
  const address = provider.address();
  if (!address || typeof address === 'string') throw new Error('TEST_PROVIDER_REQUIRED');
  directory = await mkdtemp(join(tmpdir(), 'huahuo-voiceprint-'));
  oss = new MockOssStorageAdapter(directory);
  const stub = vi.spyOn(storagePorts, 'storageFor').mockReturnValue(oss);
  restoreStorage = () => { stub.mockRestore(); };
  const env = {
    ...testJwtEnv, APP_ENV: 'test', LOG_LEVEL: 'error', REDIS_KEY_PREFIX: 'voiceprint-' + randomUUID(),
    REDIS_QUEUE_URL: redis, REDIS_CACHE_URL: process.env.REDIS_CACHE_URL,
    APP_TOKEN_SECRET: 'voiceprint-test-secret'.repeat(2), APP_PUBLIC_BASE_URL: 'http://api.test',
    STORAGE_DRIVER: 'aliyun-oss', STORAGE_ALIYUN_OSS_BUCKET: 'fixture-assets',
    STORAGE_ALIYUN_OSS_ENDPOINT: 'https://oss-cn-beijing.aliyuncs.com',
    WORKER_QUEUES: 'content,maintenance', VOICEPRINT_BASE_URL: `http://127.0.0.1:${address.port}`,
  };
  api = await buildApiServer({ config: loadTestConfig('api-server', { ...env, DATABASE_URL: process.env.TEST_DATABASE_API_URL }) });
  const workerConfig = loadTestConfig('worker', {
    ...env, DATABASE_URL: process.env.TEST_DATABASE_WORKER_URL,
    VOICEPRINT_API_TOKEN: 'fixture-voiceprint-token', VOICEPRINT_ENCRYPTION_KEY: key.toString('hex'),
  });
  workerPool = poolFor(workerConfig);
  const schedulerConfig = loadTestConfig('scheduler', { ...env, DATABASE_URL: process.env.TEST_DATABASE_SCHEDULER_URL });
  schedulerPool = poolFor(schedulerConfig);
  publisher = new QueuePublisher(schedulerConfig);
  scheduler = new TaskScheduler(schedulerPool, publisher);
  workers = createTaskWorkers(workerPool, workerConfig);
  await vi.waitFor(() => expect(workers.healthy()).toBe(true));
}, 20_000);

afterAll(async () => {
  await workers?.close();
  await Promise.all([api?.close(), workerPool?.end(), schedulerPool?.end(), publisher?.close(), root.end()]);
  restoreStorage?.();
  provider.closeAllConnections();
  await new Promise<void>(resolve => provider.close(() => resolve()));
  if (directory) await rm(directory, { recursive: true, force: true });
});

async function account(member = true) {
  const userId = await insertFixtureUser(root);
  const headers = fixtureScopeHeaders(await insertFixtureSession(root, userId));
  if (member) await root.query(`INSERT INTO account_memberships(membership_id,user_id,level_code,status,policy_version,source,expires_at)
    VALUES($1,$2,'pro','active','fixture','test',now()+interval '1 day')`, [randomUUID(), userId]);
  return { userId, headers };
}

type Account = Awaited<ReturnType<typeof account>>;
function write(user: Account, method: 'POST' | 'PATCH' | 'DELETE', url: string,
  payload?: Record<string, unknown>, options?: { version?: string; key?: string }) {
  return api.inject({ method, url, payload, headers: { ...user.headers, 'idempotency-key': options?.key ?? randomUUID(),
    ...(options?.version && { 'if-match': options.version }) } });
}

async function upload(user: Account, value = 'fixture-sample') {
  const content = Buffer.from(value);
  const token = await write(user, 'POST', '/api/v1/media/upload-token', {
    fileName: 'sample.m4a', mimeType: 'audio/mp4', sizeBytes: content.length,
  });
  expect(token.statusCode, token.body).toBe(200);
  const data = token.json().data;
  await oss.uploadPart(data.uploadUrl, content, data.headers);
  const receipt = await write(user, 'POST', `/api/v1/media/uploads/${data.uploadId}/complete`, {});
  expect(receipt.statusCode, receipt.body).toBe(200);
  return receipt.json().data.resource.resourceId as string;
}

const list = async (user: Account) => (await api.inject({ method: 'GET', url: base, headers: user.headers })).json().data;
async function submit(user: Account, resourceId: string, target?: { id: string; version: string }) {
  const result = await write(user, 'POST', target ? `${base}/${target.id}/enrollments` : base + '/enrollments',
    { resourceId, consentVersion: 'v1', ...(!target && { isSelf: true }) }, { version: target?.version });
  expect(result.statusCode, result.body).toBe(202);
  return result.json().data.task.taskId as string;
}

async function result(user: Account, taskId: string, state: 'succeeded' | 'failed' | 'cancelled') {
  await vi.waitFor(async () => {
    await scheduler.tick();
    const detail = await api.inject({ method: 'GET', url: '/api/v1/tasks/' + taskId, headers: user.headers });
    expect(detail.statusCode, detail.body).toBe(200);
    expect(detail.json().data.task.state, detail.body).toBe(state);
  }, { interval: 100, timeout: 7000 });
}

function decrypt(ciphertext: Buffer, userId: string, personId: string) {
  const cipher = createDecipheriv('aes-256-gcm', key, ciphertext.subarray(0, 12));
  cipher.setAAD(Buffer.from(JSON.stringify([userId, personId, modelId])));
  cipher.setAuthTag(ciphertext.subarray(12, 28));
  return Buffer.concat([cipher.update(ciphertext.subarray(28)), cipher.final()]);
}

it('claims a private sample, saves encrypted templates, and replaces only after successful re-recording', async () => {
  const user = await account(), other = await account();
  const source = await upload(user);
  const payload = { resourceId: source, isSelf: true, consentVersion: 'v1' };
  expect((await write(other, 'POST', base + '/enrollments', payload)).statusCode).toBe(404);
  const idem = randomUUID();
  const first = await write(user, 'POST', base + '/enrollments', payload, { key: idem });
  expect(first.statusCode, first.body).toBe(202);
  const initial = first.json().data;
  expect((await write(user, 'POST', base + '/enrollments', payload, { key: idem })).json().data).toEqual(initial);
  expect((await api.inject({ method: 'GET', url: `/api/v1/media/resources/${source}/playback`, headers: user.headers })).statusCode).toBe(404);
  expect(await list(user)).toMatchObject({ count: 0, enabled: false, effective: false });
  await result(user, initial.task.taskId, 'succeeded');
  const [{ personId, version }] = (await list(user)).items;
  const dbTemplate = async () => (await root.query<{ template_ciphertext: Buffer }>(
    'SELECT template_ciphertext FROM voiceprints WHERE person_id=$1', [personId])).rows[0]!.template_ciphertext;
  const old = await dbTemplate();
  expect(decrypt(old, user.userId, personId).readFloatLE(0)).toBe(1);
  expect(() => decrypt(old, other.userId, personId)).toThrow();
  const bad = await submit(user, await upload(user, 'bad-fixture-sample'), { id: personId, version });
  await result(user, bad, 'failed');
  expect(await dbTemplate()).toEqual(old);
  const next = await submit(user, await upload(user, 'second-fixture-sample'), { id: personId, version });
  await result(user, next, 'succeeded');
  expect(decrypt(await dbTemplate(), user.userId, personId).readFloatLE(4)).toBe(1);
  expect(await list(user)).toMatchObject({ count: 1, items: [{ personId, version: '2', displayName: '我' }] });
  expect((await write(other, 'DELETE', base + '/' + personId, undefined, { version: '2' })).statusCode).toBe(404);
  expect((await write(user, 'PATCH', base + '/' + personId, { displayName: '旧请求' }, { version })).statusCode).toBe(412);
  expect((await write(user, 'PATCH', base + '/' + personId, { displayName: '小林' }, { version: '2' })).statusCode).toBe(200);
  expect((await write(user, 'DELETE', base + '/' + personId, undefined, { version: '3' })).json().data.count).toBe(0);

  await vi.waitFor(async () => {
    await scheduler.tick();
    expect((await root.query('SELECT 1 FROM resources WHERE resource_id=$1', [source])).rowCount).toBe(0);
  }, { interval: 100, timeout: 9000 });
}, 20_000);

it('keeps the membership switch through expiry and fences a cancelled enrollment', async () => {
  const free = await account(false), user = await account();
  expect((await write(free, 'PATCH', base + '/settings', { enabled: true })).statusCode).toBe(403);
  expect((await write(user, 'PATCH', base + '/settings', { enabled: true })).json().data).toEqual({ enabled: true, effective: false });
  const task = await submit(user, await upload(user));
  expect((await write(user, 'POST', `/api/v1/tasks/${task}/cancel`, {})).statusCode).toBe(200);
  await result(user, task, 'cancelled');
  const again = await submit(user, await upload(user));
  await result(user, again, 'succeeded');
  expect(await list(user)).toMatchObject({ enabled: true, effective: true, count: 1 });
  await root.query("UPDATE account_memberships SET expires_at=now()-interval '1 second' WHERE user_id=$1", [user.userId]);
  expect(await list(user)).toMatchObject({ eligible: false, enabled: true, effective: false, count: 1 });
  await root.query("UPDATE account_memberships SET expires_at=now()+interval '1 day' WHERE user_id=$1", [user.userId]);
  expect(await list(user)).toMatchObject({ eligible: true, enabled: true, effective: true, count: 1 });
}, 12_000);

it('commits at most five people even if two enrollments both enter the queue', async () => {
  const user = await account();
  await root.query(`INSERT INTO voiceprints(person_id,user_id,is_self,display_name,model_id,template_ciphertext,key_version,consent_version,consented_at)
    SELECT gen_random_uuid(),$1,false,'同名',$2,'\\x00'::bytea,'v1','v1',now() FROM generate_series(1,4)`, [user.userId, modelId]);
  const samples = await Promise.all([upload(user), upload(user)]);
  const receipts = await Promise.all(samples.map(resourceId => write(user, 'POST', base + '/enrollments',
    { resourceId, isSelf: false, displayName: '同名', consentVersion: 'v1' })));
  for (const receipt of receipts) expect(receipt.statusCode, receipt.body).toBe(202);
  const ids = receipts.map(receipt => receipt.json().data.task.taskId);
  await vi.waitFor(async () => {
    await scheduler.tick();
    const rows = (await root.query("SELECT state,error_code FROM tasks WHERE id=ANY($1::uuid[]) ORDER BY state", [ids])).rows;
    expect(rows).toEqual([{ state: 'failed', error_code: 'VOICEPRINT_LIMIT_REACHED' }, { state: 'succeeded', error_code: null }]);
  }, { interval: 100, timeout: 7000 });
  expect(await list(user)).toMatchObject({ count: 5, limit: 5 });
  expect((await root.query(`SELECT count(*)::int AS count FROM pg_constraint c JOIN pg_namespace n ON n.oid=c.connamespace
    WHERE c.contype='f' AND n.nspname='public'`)).rows[0].count).toBe(0);
}, 12_000);
