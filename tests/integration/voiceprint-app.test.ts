import { claimVoiceprint, yieldVoiceprint } from '../../src/modules/voiceprint/task-dispatch.js';
import { VoiceprintDispatch } from '../../src/modules/voiceprint/dispatch.js';
import { createTestTaskEngine } from '../support/task-engine.js';
import { createVoiceprints } from '../../src/modules/voiceprint/matching.js';
import { transaction } from '../../src/modules/identity/store.js';
import { VoiceprintRoster } from '../../src/modules/voiceprint/roster.js';
import { VoiceprintAssociation } from '../../src/modules/voiceprint/association.js';
import { voiceprintConnection, voiceprintMilvusClient } from '../../src/integrations/voiceprint/connection.js';
import { prepareVoiceprints, voiceprintTarget } from '../../src/integrations/voiceprint/schema.js';
import { MilvusVoiceprints, type Template } from '../../src/integrations/voiceprint/store.js';
import { randomUUID } from 'node:crypto';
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
import { createTaskScheduler } from '../../src/apps/task-workflows.js';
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
const localMilvus = process.env.TEST_MILVUS_MODE === 'local';
const connection = {
  MILVUS_ADDRESS: localMilvus ? process.env.TEST_MILVUS_ADDRESS : '127.0.0.1:1',
  MILVUS_USERNAME: process.env.TEST_MILVUS_USERNAME ?? 'test', MILVUS_PASSWORD: process.env.TEST_MILVUS_PASSWORD ?? 'test',
  MILVUS_TLS: 'false', VOICEPRINT_MILVUS_INDEX_TYPE: 'FLAT', VOICEPRINT_MILVUS_COLLECTION: 'app_voiceprint_test',
};
const templates = new Map<string, Template>();
let busyResponses = 0;
let unavailableResponses = 0;
let afterWrite: (() => Promise<void>) | undefined;
const put = MilvusVoiceprints.prototype.put;
const base = '/api/v1/voiceprints';
const modelId = 'fixture-model';
let api: Awaited<ReturnType<typeof buildApiServer>>;
let rolloutConfig: ReturnType<typeof loadTestConfig>;
let workers: ReturnType<typeof createTaskWorkers>;
let services: ReturnType<typeof createVoiceprints>;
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
    if (request.url === '/readyz') {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ status: 'ready', dimension: 192, modelId }));
      return;
    }
    const audio = body.includes('fixture-sample');
    if (request.url !== '/v1/embeddings' || request.headers.authorization !== 'Bearer fixture-voiceprint-token'
      || request.headers['x-voiceprint-app-sample'] !== 'true'
      || !body.includes('name="audio"') || !audio) {
      response.writeHead(400).end();
    } else if (body.includes('busy-fixture-sample') && busyResponses++ < 4) {
      response.writeHead(429, { 'Retry-After': '0' }).end();
    } else if (body.includes('outage-fixture-sample') && unavailableResponses++ < 4) {
      response.writeHead(503).end();
    } else if (body.includes('bad-fixture-sample')) {
      response.writeHead(422).end();
    } else if (body.includes('clipped-fixture-sample')) {
      response.writeHead(422, { 'content-type': 'application/json' }).end(JSON.stringify({ code: 'clipped_audio' }));
    } else {
      const axis = body.includes('second-fixture-sample') ? 1 : 0;
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        modelId, dimension: 192, vector: Array.from({ length: 192 }, (_, i) => Number(i === axis)),
        durationMs: body.includes('long-fixture-sample') ? 15_001
          : body.includes('lower-fixture-sample') ? 10_000 : body.includes('upper-fixture-sample') ? 15_000 : 12_000,
        speechMs: 7000,
      }));
    }
  });
});

beforeAll(async () => {
  await migrate(migrator);
  if (localMilvus) {
    if (!/^127\.0\.0\.1:\d+$/u.test(connection.MILVUS_ADDRESS ?? '')) throw new Error('ISOLATED_MILVUS_REQUIRED');
    const client = voiceprintMilvusClient(voiceprintConnection(connection));
    try {
      await client.connectPromise;
      await prepareVoiceprints(client, voiceprintTarget(connection));
    } finally { await client.closeConnection(); }
  } else {
    vi.spyOn(MilvusVoiceprints.prototype, 'remove').mockImplementation(async ids => { ids.forEach(id => templates.delete(id)); });
    vi.spyOn(MilvusVoiceprints.prototype, 'candidates').mockImplementation(async (_user, _model, refs) =>
      refs.flatMap(ref => templates.get(ref.id) ?? []));
  }
  vi.spyOn(MilvusVoiceprints.prototype, 'put').mockImplementation(async function (this: MilvusVoiceprints, ...args) {
    if (localMilvus) await put.apply(this, args);
    else templates.set(args[1], args[2]);
    await afterWrite?.();
  });
  await new Promise<void>(resolve => provider.listen(0, '127.0.0.1', resolve));
  const address = provider.address();
  if (!address || typeof address === 'string') throw new Error('TEST_PROVIDER_REQUIRED');
  directory = await mkdtemp(join(tmpdir(), 'huahuo-voiceprint-'));
  oss = new MockOssStorageAdapter(directory);
  const stub = vi.spyOn(storagePorts, 'storageFor').mockReturnValue(oss);
  restoreStorage = () => { stub.mockRestore(); };
  const env = {
    ...connection, VOICEPRINT_THRESHOLD: '0.5', VOICEPRINT_MARGIN: '0.1', VOICEPRINT_ASR_ENABLED: 'true',
    VOICEPRINT_API_TOKEN: 'fixture-voiceprint-token',
    ...testJwtEnv, APP_ENV: 'test', LOG_LEVEL: 'error', REDIS_KEY_PREFIX: 'voiceprint-' + randomUUID(),
    REDIS_QUEUE_URL: redis, REDIS_CACHE_URL: process.env.REDIS_CACHE_URL,
    APP_TOKEN_SECRET: 'voiceprint-test-secret'.repeat(2), APP_PUBLIC_BASE_URL: 'http://api.test',
    STORAGE_DRIVER: 'aliyun-oss', STORAGE_ALIYUN_OSS_BUCKET: 'fixture-assets',
    STORAGE_ALIYUN_OSS_ENDPOINT: 'https://oss-cn-beijing.aliyuncs.com',
    TASK_LEASE_MS: '3000', WORKER_QUEUES: 'transcription,maintenance', VOICEPRINT_BASE_URL: `http://127.0.0.1:${address.port}`,
  };
  api = await buildApiServer({ config: loadTestConfig('api-server', { ...env, DATABASE_URL: process.env.TEST_DATABASE_API_URL }) });
  rolloutConfig = loadTestConfig('api-server', {
    ...env, DATABASE_URL: process.env.TEST_DATABASE_API_URL,
    VOICEPRINT_ASR_ENABLED: 'false', VOICEPRINT_BASE_URL: undefined,
  });
  const workerConfig = loadTestConfig('worker', {
    ...env, DATABASE_URL: process.env.TEST_DATABASE_WORKER_URL,
    VOICEPRINT_ASR_ENABLED: 'false',
  });
  workerPool = poolFor(workerConfig);
  services = createVoiceprints(workerConfig.voiceprint!, workerPool);
  const schedulerConfig = loadTestConfig('scheduler', { ...env, DATABASE_URL: process.env.TEST_DATABASE_SCHEDULER_URL });
  schedulerPool = poolFor(schedulerConfig);
  publisher = new QueuePublisher(schedulerConfig);
  scheduler = createTaskScheduler(schedulerPool, publisher);
  workers = createTaskWorkers(workerPool, workerConfig);
  await vi.waitFor(() => expect(workers.healthy()).toBe(true));
}, 20_000);

afterAll(async () => {
  await workers?.close();
  await services?.store.close();
  await Promise.all([api?.close(), workerPool?.end(), schedulerPool?.end(), publisher?.close(), root.end()]);
  restoreStorage?.();
  vi.restoreAllMocks();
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

async function result(user: Account, taskId: string, state: 'succeeded' | 'failed' | 'cancelled', timeout = 7000) {
  await vi.waitFor(async () => {
    await scheduler.tick();
    const detail = await api.inject({ method: 'GET', url: '/api/v1/tasks/' + taskId, headers: user.headers });
    expect(detail.statusCode, detail.body).toBe(200);
    expect(detail.json().data.task.state, detail.body).toBe(state);
  }, { interval: 100, timeout });
}

it('voiceprint claims a private sample, publishes a Milvus template, and replaces only after successful re-recording', async () => {
  const user = await account(false), other = await account(false);
  const source = await upload(user, 'lower-fixture-sample');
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
  const dbTemplate = async () => (await root.query<{ id: string }>(
    "SELECT template_id AS id FROM voiceprint_templates WHERE user_id=$1 AND person_id=$2 AND state='active'",
    [user.userId, personId])).rows[0]?.id;
  const old = await dbTemplate();
  expect(old).toBeTruthy();
  expect((await write(user, 'PATCH', base + '/settings', { enabled: true })).json().data.effective).toBe(true);
  const tooLong = await submit(user, await upload(user, 'long-fixture-sample'), { id: personId, version });
  await result(user, tooLong, 'failed');
  expect((await api.inject({ method: 'GET', url: '/api/v1/tasks/' + tooLong, headers: user.headers })).json().data.task.error)
    .toMatchObject({ code: 'VOICEPRINT_DURATION_INVALID', retryable: false });
  expect(await dbTemplate()).toBe(old);
  const bad = await submit(user, await upload(user, 'bad-fixture-sample'), { id: personId, version });
  await result(user, bad, 'failed');
  expect((await api.inject({ method: 'GET', url: '/api/v1/tasks/' + bad, headers: user.headers })).json().data.task.error)
    .toMatchObject({ code: 'VOICEPRINT_AUDIO_INVALID', retryable: false });
  const clipped = await submit(user, await upload(user, 'clipped-fixture-sample'), { id: personId, version });
  await result(user, clipped, 'failed');
  expect((await api.inject({ method: 'GET', url: '/api/v1/tasks/' + clipped, headers: user.headers })).json().data.task.error)
    .toMatchObject({ code: 'VOICEPRINT_CLIPPED', retryable: false });
  expect(await dbTemplate()).toEqual(old);
  const next = await submit(user, await upload(user, 'second-fixture-sample upper-fixture-sample'), { id: personId, version });
  await result(user, next, 'succeeded');
  expect(await dbTemplate()).not.toEqual(old);
  expect((await list(user)).effective).toBe(true);
  expect(await list(user)).toMatchObject({ count: 1, items: [{ personId, version: '2', displayName: '我' }] });
  expect((await write(other, 'DELETE', base + '/' + personId, undefined, { version: '2' })).statusCode).toBe(404);
  expect((await write(user, 'PATCH', base + '/' + personId, { displayName: '旧请求' }, { version })).statusCode).toBe(412);
  expect((await write(user, 'PATCH', base + '/' + personId, { displayName: '小林' }, { version: '2' })).statusCode).toBe(200);
  expect((await write(user, 'DELETE', base + '/' + personId, undefined, { version: '3' })).json().data.count).toBe(0);

  expect(await dbTemplate()).toBeUndefined();
  await vi.waitFor(async () => {
    await scheduler.tick();
    expect((await root.query('SELECT 1 FROM resources WHERE resource_id=$1', [source])).rowCount).toBe(0);
  }, { interval: 100, timeout: 9000 });
}, 20_000);

it('voiceprint keeps the membership switch through expiry and fences a cancelled enrollment', async () => {
  const free = await account(false), user = await account();
  expect(await list(free)).toMatchObject({ eligible: true, enabled: false });
  expect((await write(free, 'PATCH', base + '/settings', { enabled: true })).statusCode).toBe(200);
  expect(await list(free)).toMatchObject({ eligible: true, enabled: true });
  expect((await write(user, 'PATCH', base + '/settings', { enabled: true })).json().data).toEqual({ enabled: true, effective: false });
  const task = await submit(user, await upload(user));
  expect((await write(user, 'POST', `/api/v1/tasks/${task}/cancel`, {})).statusCode).toBe(200);
  await result(user, task, 'cancelled');
  const again = await submit(user, await upload(user));
  await result(user, again, 'succeeded');
  expect(await list(user)).toMatchObject({ enabled: true, effective: true, count: 1 });
  await root.query("UPDATE account_memberships SET expires_at=now()-interval '1 second' WHERE user_id=$1", [user.userId]);
  expect(await list(user)).toMatchObject({ eligible: true, enabled: true, effective: true, count: 1 });
  await root.query("UPDATE account_memberships SET expires_at=now()+interval '1 day' WHERE user_id=$1", [user.userId]);
  expect(await list(user)).toMatchObject({ eligible: true, enabled: true, effective: true, count: 1 });
}, 12_000);

it('voiceprint commits at most five people even if two enrollments both enter the queue', async () => {
  const user = await account();
  await root.query(`INSERT INTO voiceprint_people(person_id,user_id,is_self,display_name,consent_version,consented_at)
    SELECT gen_random_uuid()::text,$1,false,'同名','v1',now() FROM generate_series(1,4)`, [user.userId]);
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

it.each(['cancel', 'expire', 'delete'] as const)('voiceprint handles a late enrollment after %s', async action => {
  const user = await account();
  const first = await submit(user, await upload(user));
  await result(user, first, 'succeeded');
  const [person] = (await list(user)).items;
  const taskId = await submit(user, await upload(user, 'second-fixture-sample'), { id: person.personId, version: person.version });
  let acted = false;
  afterWrite = async () => {
    if (action === 'cancel') {
      const cancelled = await write(user, 'POST', `/api/v1/tasks/${taskId}/cancel`, {});
      acted = cancelled.statusCode === 200;
    } else if (action === 'delete') {
      const deleted = await write(user, 'DELETE', base + '/' + person.personId, undefined, { version: person.version });
      acted = deleted.statusCode === 200;
    } else {
      await root.query("UPDATE account_memberships SET expires_at=now() WHERE user_id=$1", [user.userId]);
      acted = true;
    }
  };
  try {
    const expected = { cancel: 'cancelled', expire: 'succeeded', delete: 'failed' } as const;
    await result(user, taskId, expected[action]);
    expect(acted).toBe(true);
    const expectedPerson = action === 'expire' ? { ...person, version: '2' } : person;
    expect((await list(user)).items).toEqual(action === 'delete' ? [] : [expectedPerson]);
    const live = await root.query("SELECT state FROM voiceprint_templates WHERE user_id=$1 AND state<>'retired'", [user.userId]);
    expect(live.rows).toEqual(action === 'delete' ? [] : [{ state: 'active' }]);
  } finally { afterWrite = undefined; }
}, 15_000);

it('voiceprint validates ownership, consent, duplicate self and expired membership operations', async () => {
  const user = await account();
  const resourceId = await upload(user);
  const url = base + '/enrollments';
  expect((await write(user, 'POST', url, { resourceId, isSelf: false, consentVersion: 'v1' })).statusCode).toBe(400);
  expect((await write(user, 'POST', url, { resourceId, isSelf: true, consentVersion: 'expired' })).statusCode).toBe(400);
  const task = await submit(user, resourceId);
  const other = await account();
  expect((await api.inject({ url: '/api/v1/tasks/' + task, headers: other.headers })).statusCode).toBe(404);
  await result(user, task, 'succeeded');
  const duplicate = await write(user, 'POST', url, { resourceId: await upload(user), isSelf: true, consentVersion: 'v1' });
  expect(duplicate.statusCode).toBe(409);
  const [person] = (await list(user)).items;
  await root.query("UPDATE account_memberships SET status='expired' WHERE user_id=$1", [user.userId]);
  expect((await write(user, 'PATCH', base + '/' + person.personId, { displayName: '新姓名' }, { version: '1' })).statusCode).toBe(200);
  expect((await write(user, 'PATCH', base + '/settings', { enabled: false })).statusCode).toBe(200);
  expect((await write(user, 'DELETE', base + '/' + person.personId, undefined, { version: '2' })).statusCode).toBe(200);
}, 15_000);

it('voiceprint rechecks the roster version, consent and switch before ASR writes regardless of membership', async () => {
  const user = await account();
  await result(user, await submit(user, await upload(user)), 'succeeded');
  const { userId } = user;
  const [person] = (await list(user)).items;
  const enabled = (value: boolean) => write(user, 'PATCH', base + '/settings', { enabled: value });
  const { matching } = services;
  expect((await matching.authorizedRoster(userId)).refs).toEqual([]);
  await enabled(true);
  const association = new VoiceprintAssociation(matching);
  const roster = await matching.authorizedRoster(userId);
  expect(roster.candidates).toHaveLength(1);
  const missing = vi.spyOn(services.store, 'candidates').mockResolvedValueOnce([]);
  try { await expect(matching.authorizedRoster(userId)).rejects.toMatchObject({ code: 'VOICEPRINT_TEMPLATES_INCOMPLETE' }); }
  finally { missing.mockRestore(); }
  await root.query("UPDATE voiceprint_templates SET model_id='retired-model' WHERE user_id=$1 AND state='active'", [userId]);
  await expect(matching.authorizedRoster(userId)).rejects.toMatchObject({ code: 'VOICEPRINT_MODEL_MISMATCH' });
  await root.query("UPDATE voiceprint_templates SET model_id=$2 WHERE user_id=$1 AND state='active'", [userId,modelId]);
  const confirm = () => transaction(workerPool, tx => association.confirm(tx, userId, {
    roster, links: [{ speakerId: 'speaker_0', personId: person.personId }],
  }));
  expect(await confirm()).toEqual([{ speakerId: 'speaker_0', personId: person.personId, displayName: '我' }]);
  await enabled(false);
  expect(await confirm()).toEqual([]);
  await enabled(true);
  await root.query("UPDATE account_memberships SET expires_at=now() WHERE user_id=$1", [userId]);
  expect(await confirm()).toEqual([{ speakerId: 'speaker_0', personId: person.personId, displayName: '我' }]);
  await root.query("UPDATE account_memberships SET expires_at=now()+interval '1 day' WHERE user_id=$1", [userId]);
  await root.query("UPDATE voiceprint_people SET consent_version='outdated' WHERE user_id=$1", [userId]);
  expect(await confirm()).toEqual([]);
  await root.query("UPDATE voiceprint_people SET consent_version='v1' WHERE user_id=$1", [userId]);
  await write(user, 'PATCH', base + '/' + person.personId, { displayName: '新名字' }, { version: person.version });
  expect(await confirm()).toEqual([]);
  await root.query("UPDATE users SET status='deleted',deleted_at=now() WHERE id=$1", [userId]);
  await services.roster.revokeDeletedAccounts();
  await services.roster.cleanup(userId);
  expect((await root.query('SELECT 1 FROM voiceprint_people WHERE user_id=$1', [userId])).rowCount).toBe(0);
  expect((await root.query('SELECT 1 FROM voiceprint_templates WHERE user_id=$1', [userId])).rowCount).toBe(0);
}, 15_000);

it('voiceprint rolls back a failed publication and retries with a single active template', async () => {
  const user = await account();
  const publish = VoiceprintRoster.prototype.publish;
  let rejectedId: string | undefined;
  const spy = vi.spyOn(VoiceprintRoster.prototype, 'publish')
    .mockImplementationOnce(async function (this: VoiceprintRoster, ...args) {
      await publish.apply(this, args);
      rejectedId = args[4];
      throw new Error('FIXTURE_ABORT_AFTER_SWITCH');
    });
  try {
    const taskId = await submit(user, await upload(user));
    await result(user, taskId, 'succeeded');
    expect(spy).toHaveBeenCalledTimes(2);
    const { rows } = await root.query(`SELECT t.template_id, p.version FROM voiceprint_templates t
      JOIN voiceprint_people p USING(user_id,person_id) WHERE t.user_id=$1 AND t.state='active'`, [user.userId]);
    expect(rows).toHaveLength(1);
    expect(rows[0].version).toBe('1');
    expect(rows[0].template_id).not.toBe(rejectedId);
    expect((await root.query('SELECT 1 FROM voiceprint_templates WHERE template_id=$1', [rejectedId])).rowCount).toBe(0);
    const [person] = (await list(user)).items;
    expect(await services.store.candidates(user.userId, modelId, [{ id: rejectedId!, personId: person.personId }])).toEqual([]);
    expect(await services.store.candidates(user.userId, modelId, [{ id: rows[0].template_id, personId: person.personId }])).toHaveLength(1);
    if (localMilvus) {
      expect(await services.store.candidates(randomUUID(), modelId, [{ id: rows[0].template_id, personId: person.personId }])).toEqual([]);
    }
  } finally { spy.mockRestore(); }
}, 15_000);

it('voiceprint retries a lost Milvus write response and safely repeats failed vector cleanup', async () => {
  const user = await account();
  const { userId } = user;
  afterWrite = async () => {
    afterWrite = undefined;
    throw new Error('FIXTURE_LOST_UPSERT_RESPONSE');
  };
  try {
    await result(user, await submit(user, await upload(user)), 'succeeded');
  } finally { afterWrite = undefined; }
  const { rows } = await root.query(`SELECT template_id AS id,person_id AS "personId",state
    FROM voiceprint_templates WHERE user_id=$1 ORDER BY state`, [userId]);
  expect(rows.map(row => row.state)).toEqual(['active', 'retired']);
  const [current, lost] = rows;
  const candidates = (ref: typeof lost) => services.store.candidates(userId, modelId, [ref]);
  expect(await candidates(lost)).toHaveLength(1);
  await root.query('UPDATE voiceprint_templates SET cleanup_after=now() WHERE template_id=$1', [lost.id]);
  const failure = vi.spyOn(services.store, 'remove').mockRejectedValueOnce(new Error('FIXTURE_DELETE_FAILED'));
  try {
    await expect(services.roster.cleanup(userId)).rejects.toThrow('FIXTURE_DELETE_FAILED');
  } finally { failure.mockRestore(); }
  expect(await services.roster.read(workerPool, userId, modelId)).toEqual([{ id: current.id, personId: current.personId }]);
  await services.roster.cleanup(userId);
  expect(await candidates(lost)).toEqual([]);
  expect(await candidates(current)).toHaveLength(1);
}, 15_000);

it('voiceprint counts the same person once across models and revokes all their templates', async () => {
  const user = await account();
  await result(user, await submit(user, await upload(user)), 'succeeded');
  const [person] = (await list(user)).items;
  const previousModel = 'previous-fixture-model';
  const id = randomUUID();
  const { userId } = user;
  const { personId } = person;
  const [template] = (await services.matching.roster(userId)).candidates;
  await services.store.put(userId, id, { ...template!, modelId: previousModel }, performance.now() + 10_000);
  await root.query(`INSERT INTO voiceprint_templates(template_id,user_id,person_id,model_id,state)
    VALUES($1,$2,$3,$4,'active')`, [id, userId, personId, previousModel]);
  expect(await list(user)).toMatchObject({ count: 1, items: [person] });
  expect((await write(user, 'DELETE', base + '/' + personId, undefined, { version: person.version })).statusCode).toBe(200);
  expect(await services.roster.read(workerPool, userId, previousModel)).toEqual([]);
  expect(await services.roster.read(workerPool, userId, modelId)).toEqual([]);
  await services.roster.cleanup(userId);
  expect(await services.store.candidates(userId, previousModel, [{ id, personId }])).toEqual([]);
}, 15_000);

it('voiceprint staged rollout leaves samples unclaimed and queues no new work for old workers', async () => {
  const user = await account();
  const resourceId = await upload(user);
  const staged = await buildApiServer({ config: rolloutConfig });
  try {
    const response = await staged.inject({
      method: 'POST', url: base + '/enrollments', headers: { ...user.headers, 'idempotency-key': randomUUID() },
      payload: { resourceId, isSelf: true, consentVersion: 'v1' },
    });
    expect(response.statusCode, response.body).toBe(503);
    expect(response.json().error.code).toBe('VOICEPRINT_SERVICE_UNAVAILABLE');
    expect((await root.query('SELECT 1 FROM resources WHERE resource_id=$1', [resourceId])).rowCount).toBe(0);
    expect((await root.query("SELECT 1 FROM tasks WHERE user_id=$1 AND kind='voiceprint.enroll'", [user.userId])).rowCount).toBe(0);
  } finally { await staged.close(); }
});


it('voiceprint keeps one enrollment receipt through more busy responses than its error retry budget', async () => {
  const user = await account();
  const task = await submit(user, await upload(user, 'busy-fixture-sample'));
  await result(user, task, 'succeeded');
  const { rows } = await root.query("SELECT attempt_no,resume_count,error_code FROM tasks WHERE id=$1", [task]);
  expect(rows).toEqual([{ attempt_no: 5, resume_count: 4, error_code: null }]);
  expect(busyResponses).toBe(5);
  expect(await list(user)).toMatchObject({ count: 1 });
}, 12_000);

it('voiceprint keeps the accepted sample and original task across four consecutive provider outages', async () => {
  const user = await account();
  const taskId = await submit(user, await upload(user, 'outage-fixture-sample'));
  await result(user, taskId, 'succeeded', 24_000);
  const task = (await root.query('SELECT attempt_no,resume_count,voiceprint_failures FROM tasks WHERE id=$1', [taskId])).rows[0];
  expect(task).toEqual({ attempt_no: 5, resume_count: 4, voiceprint_failures: 4 });
  expect((await list(user)).count).toBe(1);
}, 28_000);

it('voiceprint shares the 4:1 dispatch order across Worker leases and drains a lone class continuously', async () => {
  await workers.close();
  const userId = await insertFixtureUser(root);
  const { rows: [previous] } = await root.query<{
    enrollments_since_match: number; inflight_limit: number; resume_after: Date; probe_after: Date;
  }>('SELECT enrollments_since_match,inflight_limit,resume_after,probe_after FROM voiceprint_dispatch WHERE id=true');
  try {
    await root.query("UPDATE voiceprint_dispatch SET enrollments_since_match=0,inflight_limit=2,resume_after=now(),probe_after=now()+interval '15 seconds' WHERE id=true");
    const enroll = await insert('voiceprint.enroll', 6, 'voiceprint');
    const match = await insert('voiceprint.match-transcript', 2, 'voiceprint');
    const owners = [randomUUID(), randomUUID()];
    const engines = owners.map(() => createTestTaskEngine(workerPool));
    const claimed: string[] = [];
    for (const [index, expected] of [...enroll.slice(0, 4), match[0], ...enroll.slice(4), match[1]].entries()) {
      const worker = index % engines.length;
      const engine = engines[worker]!;
      const attempt = await claimVoiceprint(engine, owners[worker]!, 4, 2, { enroll: true, match: true });
      expect(attempt?.task.id).toBe(expected);
      expect(attempt?.task.queue).toBe('voiceprint');
      claimed.push(attempt!.task.id);
      await engine.finish(attempt!, 'dispatch-fixture', 0);
    }
    expect(new Set(claimed).size).toBe(8);
    const lone = await insert('voiceprint.match-transcript', 4, 'voiceprint');
    expect(await claimVoiceprint(engines[0]!, owners[0]!, 4, 2, { enroll: true, match: false })).toBeNull();
    const parallel = await Promise.all(owners.flatMap((owner, index) =>
      [claimVoiceprint(engines[index]!, owner, 4, 2, { enroll: true, match: true }), claimVoiceprint(engines[index]!, owner, 4, 2, { enroll: true, match: true })]));
    const active = parallel.filter(attempt => attempt !== null);
    expect(active.map(attempt => attempt.task.id).sort()).toEqual(lone.slice(0, 2).sort());
    await yieldVoiceprint(engines[0]!, active[0]!, 1000, undefined, 'VOICEPRINT_SERVICE_BUSY');
    expect((await root.query('SELECT inflight_limit FROM voiceprint_dispatch')).rows[0]?.inflight_limit).toBe(1);
  } finally {
    // This suite shares an isolated database with the FunASR workflows. Its
    // synthetic leased tasks and dispatch cursor must be restored before they run.
    await transaction(root, async tx => {
      const { rows } = await tx.query<{ id: string }>(
        "SELECT id FROM tasks WHERE user_id=$1 AND trace_id='dispatch-fixture'", [userId]);
      const ids = rows.map(row => row.id);
      for (const table of ['task_attempts', 'task_events', 'task_results', 'task_outbox']) {
        await tx.query(`DELETE FROM ${table} WHERE task_id=ANY($1::uuid[])`, [ids]);
      }
      await tx.query('DELETE FROM tasks WHERE user_id=$1 AND id=ANY($2::uuid[])', [userId, ids]);
      await tx.query(`UPDATE voiceprint_dispatch SET enrollments_since_match=$1,inflight_limit=$2,
        resume_after=$3,probe_after=$4 WHERE id=true`,
      [previous!.enrollments_since_match, previous!.inflight_limit, previous!.resume_after, previous!.probe_after]);
    });
  }

  async function insert(kind: string, count: number, queue: string) {
    const ids: string[] = Array.from({ length: count }, () => randomUUID());
    for (const [index, id] of ids.entries()) await root.query(`
      INSERT INTO tasks(id,user_id,kind,queue,state,trace_id,external_reference,available_at)
      VALUES($1,$2,$3,$4,CASE WHEN $3='voiceprint.match-transcript' THEN 'waiting_external' ELSE 'queued' END,'dispatch-fixture',$1::uuid::text,now()-interval '10 minutes'+$5*interval '1 second')`,
    [id, userId, kind, queue, index]);
    return ids;
  }
}, 12_000);

it('raises and lowers the voiceprint dispatch ceiling without interrupting claimed tasks',async()=>{
  await workers.close();
  const userId=await insertFixtureUser(root);
  const ids=Array.from({length:3},()=>randomUUID());
  const {rows:[cursor]}=await root.query('SELECT enrollments_since_match,inflight_limit,resume_after,probe_after FROM voiceprint_dispatch WHERE id=true');
  await root.query("UPDATE voiceprint_dispatch SET enrollments_since_match=0,inflight_limit=2,resume_after=now() WHERE id=true");
  for(const [index,id] of ids.entries())await root.query(`INSERT INTO tasks(id,user_id,kind,queue,state,trace_id,external_reference,available_at)
    VALUES($1,$2,'voiceprint.enroll','voiceprint','queued','concurrency-fixture',$1::uuid::text,now()-interval '1 minute'+$3*interval '1 second')`,[id,userId,index]);
  const engine=createTestTaskEngine(workerPool),started:string[]=[];
  const releases=new Map<string,()=>void>();
  const report=vi.fn();
  const dispatch=new VoiceprintDispatch(engine,randomUUID(),1,4,async attempt=>{
    const id=attempt.task.id;
    started.push(id);
    await new Promise<void>(resolve=>releases.set(id,resolve));
    await engine.finish(attempt,'dispatch-fixture',0);
  },report,{enroll:true,match:true});
  try{
    await vi.waitFor(()=>expect(started).toEqual(ids.slice(0,1)),{timeout:3000});
    dispatch.updateConcurrency(2);
    // The second slot becomes available while the first task is still held.
    await vi.waitFor(()=>expect(started).toEqual(ids.slice(0,2)),{timeout:3000});
    dispatch.updateConcurrency(1);
    releases.get(ids[0]!)!();
    await vi.waitFor(async()=>expect((await root.query('SELECT state FROM tasks WHERE id=$1',[ids[0]])).rows[0].state).toBe('succeeded'));
    await new Promise(resolve=>setTimeout(resolve,400));
    expect(started).toEqual(ids.slice(0,2));
    releases.get(ids[1]!)!();
    await vi.waitFor(()=>expect(started).toEqual(ids),{timeout:3000});
    releases.get(ids[2]!)!();
    await vi.waitFor(async()=>expect((await root.query("SELECT count(*)::int n FROM tasks WHERE id=ANY($1) AND state='succeeded'",[ids])).rows[0].n).toBe(3));
    expect(report).not.toHaveBeenCalled();
  }finally{
    dispatch.stop();
    for(const release of releases.values())release();
    await dispatch.close();
    await transaction(root,async tx=>{
      for(const table of ['task_attempts','task_events','task_results','task_outbox'])await tx.query(`DELETE FROM ${table} WHERE task_id=ANY($1::uuid[])`,[ids]);
      await tx.query('DELETE FROM tasks WHERE id=ANY($1::uuid[])',[ids]);
      await tx.query('UPDATE voiceprint_dispatch SET enrollments_since_match=$1,inflight_limit=$2,resume_after=$3,probe_after=$4 WHERE id=true',
        [cursor!.enrollments_since_match,cursor!.inflight_limit,cursor!.resume_after,cursor!.probe_after]);
    });
  }
},15000);

it.each(['before','after'] as const)('drains claims across the voiceprint cursor lock (%s claim)',async mode=>{
  await workers.close();
  const userId=await insertFixtureUser(root),id=randomUUID();
  const {rows:[cursor]}=await root.query('SELECT enrollments_since_match,inflight_limit,resume_after,probe_after FROM voiceprint_dispatch WHERE id=true');
  await root.query("UPDATE voiceprint_dispatch SET enrollments_since_match=0,inflight_limit=2,resume_after=now() WHERE id=true");
  await root.query(`INSERT INTO tasks(id,user_id,kind,queue,state,trace_id,external_reference,available_at)
    VALUES($1,$2,'voiceprint.enroll','voiceprint','queued','drain-fixture',$1::uuid::text,now()-interval '1 minute')`,[id,userId]);
  const engine=createTestTaskEngine(workerPool),lock=await root.connect(),executed:string[]=[];
  let released=false;
  let unlock!:()=>void;
  const gate=new Promise<void>(resolve=>{unlock=resolve;});
  await lock.query('BEGIN');
  const pid=(await lock.query('SELECT pg_backend_pid() AS pid FROM voiceprint_dispatch WHERE id=true FOR UPDATE')).rows[0].pid;
  const report=vi.fn();
  const dispatch=new VoiceprintDispatch(engine,randomUUID(),1,4,async attempt=>{
    executed.push(attempt.task.id);
    await gate;
    await engine.finish(attempt,'dispatch-fixture',0);
  },report,{enroll:true,match:true});
  try {
    await vi.waitFor(async()=>expect((await lock.query('SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))',[pid])).rowCount).toBeGreaterThan(0),{timeout:3000});
    if(mode==='before')dispatch.stop();
    await lock.query('COMMIT');lock.release();released=true;
    if(mode==='after'){
      await vi.waitFor(()=>expect(executed).toEqual([id]));
      dispatch.stop();
    }
    unlock();await dispatch.close();
    const read=async()=> (await root.query('SELECT state,attempt_no FROM tasks WHERE id=$1',[id])).rows[0];
    if(mode==='before'){
      expect(executed).toEqual([]);
      expect(await read()).toEqual({state:'queued',attempt_no:0});
      const next=await claimVoiceprint(engine,randomUUID(),4,2,{enroll:true,match:true});
      expect(next?.task.id).toBe(id);
      await engine.finish(next!,'dispatch-fixture',0);
    }
    expect(await read()).toEqual({state:'succeeded',attempt_no:1});
    expect((await root.query('SELECT count(*)::int n FROM task_results WHERE task_id=$1',[id])).rows[0].n).toBe(1);
    expect(report).not.toHaveBeenCalled();
  } finally {
    if(!released){await lock.query('ROLLBACK');lock.release();}
    unlock();await dispatch.close();
    await transaction(root,async tx=>{
      for(const table of ['task_attempts','task_events','task_results','task_outbox'])
        await tx.query(`DELETE FROM ${table} WHERE task_id=$1`,[id]);
      await tx.query('DELETE FROM tasks WHERE id=$1',[id]);
      await tx.query('UPDATE voiceprint_dispatch SET enrollments_since_match=$1,inflight_limit=$2,resume_after=$3,probe_after=$4 WHERE id=true',
        [cursor.enrollments_since_match,cursor.inflight_limit,cursor.resume_after,cursor.probe_after]);
    });
  }
},10000);
