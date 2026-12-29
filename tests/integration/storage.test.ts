import { registerClientLog } from '../../src/modules/client-logs/registration.js';
import { cleanExpiredClientLogs } from '../../src/modules/client-logs/cleanup.js';
import { buildAdminServer } from '../../src/apps/admin.js';
import { hashPassword } from '../../src/modules/identity/crypto.js';
import { RecorderBindingService } from '../../src/modules/recorder-bindings/service.js';
import { createTestTaskEngine } from '../support/task-engine.js';
import { createTaskScheduler } from '../../src/apps/task-workflows.js';
import { TaskService } from '../../src/modules/tasks/service.js';
import { ContentAssetService } from '../../src/modules/content-assets/service.js';
import { createDefaultContentAssets } from '../../src/modules/default-content-assets/provision.js';
import { beforeAll, beforeEach, afterAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { access, rm } from 'node:fs/promises';
import { Redis } from 'ioredis';
import OSS from 'ali-oss';
import { loadTestConfig as loadConfig } from '../sms-fixture.js';
import { poolFor } from '../../src/plugins/dependencies.js';
import { migrate } from '../../src/db/migrate.js';
import { StorageService } from '../../src/modules/storage/service.js';
import { StorageJobs } from '../../src/modules/storage/jobs.js';
import { ResourceClaims } from '../../src/modules/storage/resource-claims.js';
import { TemporaryUploadCleaner } from '../../src/modules/storage/temporary-upload-cleaner.js';
import { RedisTemporaryUploads } from '../../src/modules/storage/temporary-uploads.js';
import { AliyunOssStorageAdapter } from '../../src/integrations/object-storage/aliyun-oss.js';
import { MockOssStorageAdapter, mockOssUploadConfig } from '../support/oss-upload.js';
import { attachResource,replaceResourceRefs } from '../../src/modules/storage/references.js';
import { transaction } from '../../src/modules/identity/store.js';
import { buildApiServer } from '../../src/apps/api-server.js';
import { insertFixtureUser, insertFixtureSession, testJwtEnv, fixtureScopeHeaders } from './jwt-fixture.js';

const migrationUrl = process.env.TEST_DATABASE_MIGRATION_URL;
const redisUrl = process.env.REDIS_CACHE_URL;
if (!migrationUrl || !/^huahuo_test_/.test(new URL(migrationUrl).pathname.slice(1))
  || !redisUrl || !['127.0.0.1', 'localhost'].includes(new URL(redisUrl).hostname)
  || Number(new URL(redisUrl).pathname.slice(1)) < 10) throw new Error('ISOLATED_REAL_DEPENDENCIES_REQUIRED');
const prefix = `generic_upload_${randomUUID().replaceAll('-', '')}`;
const directory = `/tmp/huahuo-generic-upload-${randomUUID()}`;
const config = mockOssUploadConfig(loadConfig('api-server', {
  ...process.env, ...testJwtEnv, APP_ENV: 'test', LOG_LEVEL: 'silent', APP_TOKEN_SECRET: 'test-'.repeat(12),
  APP_PUBLIC_BASE_URL: 'http://storage.test', DATABASE_URL: process.env.TEST_DATABASE_API_URL,
  STORAGE_LOCAL_ROOT: directory, REDIS_KEY_PREFIX: prefix,
}));
config.maxUploadBytes = 1024;
const migrator = loadConfig('migrate', { ...process.env, APP_ENV: 'test', DATABASE_URL: migrationUrl });
const root = poolFor(migrator), pool = poolFor(config);
const worker = poolFor({ ...config, role: 'worker', databaseUrl: process.env.TEST_DATABASE_WORKER_URL! });
const redis = new Redis(redisUrl, { lazyConnect: true, maxRetriesPerRequest: 0, enableOfflineQueue: false });
redis.on('error', () => undefined);
const uploads = new RedisTemporaryUploads(config, redis);
const adapter = new MockOssStorageAdapter(directory);
const storage = new StorageService(pool, config, adapter, uploads);
const claims = new ResourceClaims(config, uploads);
const cleaner = new TemporaryUploadCleaner(worker, adapter, uploads, config);
const metadata = { fileName: '中文 笔记.txt', mimeType: 'text/plain', sizeBytes: 13n };
const bytes = Buffer.from('hello-storage');
const oneDay = 86400_000;

async function fixture() {
  const userId = await insertFixtureUser(root), sessionId = randomUUID(), workspaceId = randomUUID();
  const bearer = await insertFixtureSession(root, userId, sessionId, 'fixture-fixture');
  await root.query("INSERT INTO workspaces(id,user_id,display_name,is_default,bootstrap_receipt_id) VALUES($1,$2,'fixture',true,$3)", [workspaceId, userId, randomUUID()]);
  return { userId, scope: { userId, sessionId, traceId: randomUUID() }, workspaceId, bearer };
}
async function uploaded(complete = false) {
  const user = await fixture();
  const upload = await storage.createUpload(user.scope, { ...metadata, workspaceId: user.workspaceId },randomUUID());
  await adapter.uploadPart(upload.uploadUrl, bytes);
  if (complete) await storage.complete(user.scope, upload.uploadId, randomUUID());
  return { user, upload };
}
async function databaseCounts(userId: string) {
  return (await root.query(`SELECT
    (SELECT count(*)::int FROM resources WHERE user_id=$1::uuid) AS resources,
    (SELECT count(*)::int FROM storage_reservations WHERE user_id=$1::uuid) AS reservations,
    (SELECT count(*)::int FROM tasks WHERE user_id=$1::uuid) AS tasks,
    (SELECT count(*)::int FROM api_idempotency WHERE scope=$1::text) AS idempotency`, [userId])).rows[0];
}
async function forgetTestKeys() {
  const keys = await redis.keys(`${prefix}:storage:temporary:*`);
  if (keys.length) await redis.del(...keys);
}
/** Simulates elapsed retention with real Redis data; production save() keeps the deadline immutable. */
async function age(id: string) {
  const key = `${prefix}:storage:temporary:record:${id}`;
  const value = await redis.get(key);
  if (!value) throw new Error('FIXTURE_UPLOAD_REQUIRED');
  const record = JSON.parse(value) as { createdAt: number; expiresAt: number };
  const [seconds, microseconds] = await redis.time();
  // Redis runs in a VM: keep the fixture clearly expired on both clocks.
  record.expiresAt = Math.min(Date.now(), Number(seconds) * 1000 + Math.floor(Number(microseconds) / 1000)) - 60_000;
  record.createdAt = record.expiresAt - oneDay;
  await redis.set(key, JSON.stringify(record));
  await redis.zadd(`${prefix}:storage:temporary:due`, record.expiresAt, id);
}
async function claim(user: Awaited<ReturnType<typeof fixture>>, id: string, reference = randomUUID()) {
  return transaction(pool, async tx => {
    await claims.ensure(tx, user.scope, user.workspaceId, [id]);
    await attachResource(tx, user.userId, id, 'message', reference, user.workspaceId);
    return reference;
  });
}
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

describe('temporary uploads: real Redis/PostgreSQL, local OSS test double', () => {
  beforeAll(async () => {
    vi.spyOn(OSS.prototype, 'request').mockRejectedValue(new Error('NETWORK_FORBIDDEN'));
    await migrate(migrator); await redis.connect();
    await root.query('UPDATE runtime_configuration SET "values"=$1,revision=revision+1', [JSON.stringify({ 'storage.maxUploadBytes': 1024 })]);
  });
  beforeEach(forgetTestKeys);
  afterAll(async () => {
    await forgetTestKeys(); redis.disconnect();
    await root.query('UPDATE runtime_configuration SET "values"=\'{}\',revision=revision+1');
    await Promise.all([pool.end(), root.end(), worker.end()]);
    await rm(directory, { recursive: true, force: true }); vi.restoreAllMocks();
  });

  it('registers manual client log ZIPs through HTTP, serializes retries, and isolates the upload claim', async () => {
    const user = await fixture(), other = await fixture();
    const app = await buildApiServer({ config: { ...config, funAsr: undefined } });
    const read = vi.spyOn(AliyunOssStorageAdapter.prototype, 'read').mockImplementation(adapter.read.bind(adapter));
    const sign = vi.spyOn(AliyunOssStorageAdapter.prototype, 'signUploadPart').mockImplementation(adapter.signUploadPart.bind(adapter));
    const begin = vi.spyOn(AliyunOssStorageAdapter.prototype, 'beginUpload').mockImplementation(adapter.beginUpload.bind(adapter));
    const logDate = '2026-12-20';
    const zip = Buffer.from('504b0506' + '00'.repeat(18), 'hex');
    const headers = fixtureScopeHeaders(user.bearer);
    const post = (body: object, key: string = randomUUID(), auth = headers) => app.inject({
      method: 'POST', url: '/api/v1/client-logs', headers: { ...auth, 'x-idempotency-key': key }, payload: body,
    });
    async function uploadZip(content = zip) {
      const signed = await app.inject({ method: 'POST', url: '/api/v1/media/upload-token',
        headers: { ...headers, 'x-idempotency-key': randomUUID() },
        payload: { fileName: '日志.zip', mimeType: 'application/zip', sizeBytes: content.length } });
      expect(signed.statusCode, signed.body).toBe(200);
      const upload = signed.json().data;
      await adapter.uploadPart(upload.uploadUrl, content);
      return String(upload.resourceId);
    }
    try {
      const resourceId = await uploadZip(), input = { resourceId, logDate };
      expect((await post(input)).statusCode).toBe(404);
      await storage.complete(user.scope, resourceId, randomUUID());
      expect((await post(input, randomUUID(), fixtureScopeHeaders(other.bearer))).statusCode).toBe(404);
      for (const body of [{ ...input, userId: other.userId }, { ...input, logDate: '2026-02-30' }])
        expect((await post(body)).statusCode).toBe(400);
      expect((await app.inject({ method: 'POST', url: '/api/v1/client-logs', headers, payload: input })).statusCode).toBe(400);
      await expect(storage.playback(user.scope, resourceId)).rejects.toMatchObject({ code: 'RESOURCE_NOT_FOUND' });

      // Simulate losing Redis cleanup after the DB commit. Even that receipt
      // cannot reopen playback or allow assets/temporary GC to take the object.
      const forget = vi.spyOn(RedisTemporaryUploads.prototype, 'forget').mockRejectedValue(new Error('fixture Redis failure'));
      const key = randomUUID();
      let first;
      try {
        const results = await Promise.all([post(input, key), post(input), post(input, key)]);
        first = results[0]!.json().data;
        for (const result of results) {
          expect(result.statusCode, result.body).toBe(200);
          expect(result.json().data).toEqual({ logId: first.logId });
        }
        expect(read).toHaveBeenCalledTimes(1);
      } finally { forget.mockRestore(); }
      expect((await post({ ...input, logDate: '2026-12-21' }, key)).json().error.code).toBe('IDEMPOTENCY_CONFLICT');
      expect((await post({ ...input, logDate: '2026-12-21' })).json().error.code).toBe('CLIENT_LOG_DATE_CONFLICT');
      await expect(claim(user, resourceId)).rejects.toMatchObject({ code: 'UPLOAD_ALREADY_CLAIMED' });
      await expect(storage.playback(user.scope, resourceId)).rejects.toMatchObject({ code: 'RESOURCE_NOT_FOUND' });
      await expect(storage.cancel(user.scope, resourceId, randomUUID())).rejects.toMatchObject({ code: 'UPLOAD_ALREADY_CLAIMED' });
      expect(await storage.recover(user.scope, resourceId)).toMatchObject({ status: 'claimed' });
      await age(resourceId);
      expect(await cleaner.sweep()).toMatchObject({ removed: 0, retained: 1 });
      expect(await adapter.head(resourceId)).toMatchObject({ bytes: zip.length });

      const second = await uploadZip();
      await storage.complete(user.scope, second, randomUUID());
      const supplement = await post({ resourceId: second, logDate });
      expect(supplement.statusCode).toBe(200);
      expect(supplement.json().data.logId).not.toBe(first.logId);
      expect(await databaseCounts(user.userId)).toMatchObject({ resources: 0, reservations: 0, tasks: 0 });
      expect((await root.query('SELECT storage_used_bytes FROM users WHERE id=$1', [user.userId])).rows[0].storage_used_bytes).toBe('0');

      const invalid = await uploadZip(Buffer.from('not a ZIP'));
      await storage.complete(user.scope, invalid, randomUUID());
      expect((await post({ resourceId: invalid, logDate })).json().error.code).toBe('CLIENT_LOG_ZIP_REQUIRED');
      await claim(user, invalid);
      expect((await post({ resourceId: invalid, logDate })).json().error.code).toBe('UPLOAD_ALREADY_CLAIMED');
    } finally { begin.mockRestore(); sign.mockRestore(); read.mockRestore(); await app.close(); }
  }, 20_000);

  it('gates client log list and original bytes on current admin access, and retries expired object deletion', async () => {
    const user = await fixture();
    const adminConfig = mockOssUploadConfig(loadConfig('admin', {
      ...process.env, APP_ENV: 'test', ADMIN_SESSION_SECRET: 'fixture-admin-secret-'.repeat(3),
      DATABASE_URL: process.env.TEST_DATABASE_ADMIN_URL, ADMIN_PUBLIC_BASE_URL: 'http://localhost:3001',
    }));
    const app = await buildAdminServer({ config: adminConfig });
    const read = vi.spyOn(AliyunOssStorageAdapter.prototype, 'read').mockImplementation(adapter.read.bind(adapter));
    const password = 'fixture-log-access-1234', username = 'logtest-' + randomUUID();
    const adminId = randomUUID();
    try {
      await root.query("INSERT INTO admin_users(id,username,password_hash,role) VALUES ($1,$2,$3,'operator')",
        [adminId, username, await hashPassword(password)]);
      const login = await app.inject({ method: 'POST', url: '/admin/api/v1/login', headers: { origin: adminConfig.adminOrigin },
        payload: { username, password } });
      expect(login.statusCode, login.body).toBe(200);
      const headers = { cookie: String(login.headers['set-cookie']).split(';')[0]! };
      const zip = Buffer.from('504b0506' + '00'.repeat(18), 'hex');
      const file = await storage.createUpload(user.scope, { fileName: 'local.zip', mimeType: 'application/zip', sizeBytes: BigInt(zip.length) }, randomUUID());
      await adapter.uploadPart(file.uploadUrl, zip);
      await storage.complete(user.scope, file.resourceId, randomUUID());
      const { logId } = await registerClientLog(storage, claims, user.scope, { resourceId: file.resourceId, logDate: '2026-12-19' }, randomUUID());
      const base = '/admin/api/v1/client-logs', url = base + '/' + logId + '/download';
      for (const route of [base, url]) {
        expect((await app.inject({ url: route })).statusCode).toBe(401);
        expect((await app.inject({ url: route, headers })).statusCode).toBe(403);
      }
      await root.query('UPDATE admin_users SET can_read_client_logs=true WHERE id=$1', [adminId]);
      expect((await app.inject({ url: '/admin/api/v1/me', headers })).json().data.admin.canReadClientLogs).toBe(true);
      const list = await app.inject({ url: base, headers, query: { userId: user.userId, from: '2026-12-19', to: '2026-12-19' } });
      expect(list.json().data).toMatchObject({ hasMore: false, items: [{ logId, userId: user.userId, phoneMasked: null, sizeBytes: zip.length, logDate: '2026-12-19' }] });
      await root.query(`INSERT INTO user_identities(id,user_id,provider,subject_hash,subject_masked,verified_at,created_at)
        VALUES (gen_random_uuid(),$1,'phone',$2,'138****0000',NULL,'2026-01-01'),
               (gen_random_uuid(),$1,'phone',$3,'138****0001',now(),'2026-01-02'),
               (gen_random_uuid(),$1,'phone',$4,'138****0002',now(),'2026-01-03')`,
        [user.userId, ...Array.from({ length: 3 }, () => randomUUID().replaceAll('-', '').repeat(2))]);
      const bound = await app.inject({ url: base, headers, query: { userId: user.userId } });
      expect(bound.json().data.items).toEqual([{ ...list.json().data.items[0], phoneMasked: '138****0001' }]);
      expect((await app.inject({ url: base, headers, query: { userId: user.userId, from: '2026-12-20' } })).json().data.items).toEqual([]);
      // Equal timestamps must not skip or repeat packages across a cursor boundary.
      await root.query(`INSERT INTO client_logs(resource_id,user_id,log_date,uploaded_at,file_name,size_bytes,storage_bucket,object_version,expires_at,cleanup_after)
        SELECT gen_random_uuid(),user_id,log_date,uploaded_at,file_name,size_bytes,storage_bucket,object_version,expires_at,cleanup_after
        FROM client_logs, generate_series(1,30) WHERE log_id=$1`, [logId]);
      const page = (await app.inject({ url: base, headers, query: { userId: user.userId } })).json().data;
      expect(page.items).toHaveLength(30);
      expect(page.hasMore).toBe(true);
      const last = page.items[29];
      const next = (await app.inject({ url: base, headers, query: { userId: user.userId, before: last.uploadedAt, beforeId: last.logId } })).json().data;
      expect(next.items).toHaveLength(1);
      expect(next.items[0].phoneMasked).toBe('138****0001');
      expect(next.hasMore).toBe(false);
      expect(page.items.map((item: { logId: string }) => item.logId)).not.toContain(next.items[0].logId);
      const download = await app.inject({ url, headers });
      expect(download.statusCode, download.body).toBe(200);
      expect(download.rawPayload).toEqual(zip);
      expect(download.headers['cache-control']).toContain('no-store');
      expect(download.headers['content-disposition']).toContain('attachment');
      expect(read).toHaveBeenCalledWith(file.resourceId, undefined, expect.any(String), expect.any(AbortSignal));
      await root.query('UPDATE admin_users SET can_read_client_logs=false WHERE id=$1', [adminId]);
      expect((await app.inject({ url, headers })).statusCode).toBe(403);
      await root.query('UPDATE admin_users SET can_read_client_logs=true WHERE id=$1', [adminId]);
      await root.query("UPDATE client_logs SET expires_at=now()-interval '1 minute',cleanup_after=now() WHERE log_id=$1", [logId]);
      expect((await app.inject({ url, headers })).statusCode).toBe(404);
      const bucket = config.storageAliyunOss!.bucket;
      const remove = vi.spyOn(adapter, 'remove').mockRejectedValueOnce(new Error('fixture transient OSS failure'));
      try {
        expect(await cleanExpiredClientLogs(worker, adapter, bucket, uploads)).toContain(file.resourceId);
        expect((await root.query('SELECT 1 FROM client_logs WHERE log_id=$1', [logId])).rowCount).toBe(1);
        await root.query('UPDATE client_logs SET cleanup_after=now() WHERE log_id=$1', [logId]);
        expect(await cleanExpiredClientLogs(worker, adapter, bucket, uploads)).toEqual([]);
        expect((await root.query('SELECT 1 FROM client_logs WHERE log_id=$1', [logId])).rowCount).toBe(0);
        await expect(adapter.head(file.resourceId)).rejects.toBeDefined();
      } finally { remove.mockRestore(); }
    } finally {
      await root.query('DELETE FROM user_identities WHERE user_id=$1', [user.userId]);
      await root.query('DELETE FROM admin_sessions WHERE admin_id=$1', [adminId]);
      await root.query('DELETE FROM admin_users WHERE id=$1', [adminId]);
      read.mockRestore(); await app.close();
    }
  }, 20_000);

  it('retains the upload origin when the file is claimed and reused', async () => {
    const user = await fixture();
    const info = {fileName:'attachment.pdf',mimeType:'application/pdf',sizeBytes:BigInt(bytes.length),sourceKind:'chat' as const};
    const key = randomUUID();
    const upload = await storage.createUpload(user.scope,info,key);
    expect((await uploads.get(upload.uploadId))?.sourceKind).toBe('chat');
    await expect(storage.createUpload(user.scope,{...info,sourceKind:'home'},key)).rejects.toMatchObject({code:'IDEMPOTENCY_CONFLICT'});
    await adapter.uploadPart(upload.uploadUrl,bytes);
    await storage.complete(user.scope,upload.uploadId,randomUUID());
    await claim(user,upload.uploadId);
    await claim(user,upload.uploadId);
    expect((await root.query('SELECT meta FROM resources WHERE resource_id=$1',[upload.uploadId])).rows[0]).toEqual({meta:{sourceKind:'chat'}});
  });

  it('archives one asset per recorder source, preserves deletion and fences old upload receipts', async () => {
    const user = await fixture(), stranger = await fixture();
    const assets = new ContentAssetService(pool, config.appTokenSecret!, config, undefined, claims);
    const deviceId = 'SN.' + randomUUID();
    const bind = async (userId = user.userId) => {
      const id = randomUUID();
      await root.query(`INSERT INTO recorder_bindings(binding_id,user_id,device_id,model_code,generation_mode,transfer_mode)
        VALUES($1,$2,$3,'fixture','manual','manual')`, [id,userId,deviceId]);
      return id;
    };
    const bindingId = await bind();
    const recordingKey = ' 001:甲/乙. ';
    const info = {fileName:'测试.m4a',mimeType:'audio/mp4',sizeBytes:BigInt(bytes.length),deviceId,recordingKey};
    const upload = await storage.createUpload(user.scope,info,randomUUID());
    await expect(storage.createUpload(stranger.scope,info,randomUUID())).rejects.toMatchObject({code:'RECORDER_BINDING_NOT_FOUND'});
    await adapter.uploadPart(upload.uploadUrl,bytes);
    await storage.complete(user.scope,upload.uploadId,randomUUID());
    const input = {sourceKind:'recorder_card',uploadId:upload.uploadId,recordingKey,durationMs:83500} as const;
    expect(await assets.listRecordings(user.scope, deviceId)).toEqual({items: []});
    await expect(assets.archiveRecording(user.scope,deviceId,{...input,recordingKey:'other'},randomUUID()))
      .rejects.toMatchObject({code:'RECORDING_UPLOAD_MISMATCH'});
    await expect(claim(user,upload.uploadId)).rejects.toMatchObject({code:'RECORDING_UPLOAD_MISMATCH'});
    await expect(assets.createContentAsset(user.scope,{sourceKind:'recorder_card',assetKind:'audio',title:'forged',parts:{raw:''}},randomUUID()))
      .rejects.toMatchObject({code:'CONTENT_ASSET_SOURCE_RESERVED'});
    const originalRequestKey = randomUUID();
    const [first,second] = await Promise.all([originalRequestKey, randomUUID()]
      .map(key => assets.archiveRecording(user.scope,deviceId,input,key)));
    expect(first).toMatchObject({status:'synced',resourceId:upload.uploadId,processing:{stage:'pending'}});
    if (!first) throw new Error('Recording archive did not return an asset');
    expect((await root.query('SELECT source_kind FROM content_assets WHERE content_asset_id=$1',[first.contentAssetId])).rows[0]).toEqual({source_kind:'recorder_card'});
    expect(second).toEqual(first);
    expect(await uploads.get(upload.uploadId)).toBeUndefined();
    expect(await assets.archiveRecording(user.scope,deviceId,input,originalRequestKey)).toEqual(first);
    expect(await databaseCounts(user.userId)).toMatchObject({resources:1,reservations:1,tasks:0});
    expect((await root.query('SELECT size_bytes::text, meta FROM resources WHERE resource_id=$1', [upload.uploadId])).rows[0])
      .toEqual({size_bytes: String(bytes.byteLength), meta: {durationMs: 83500, sourceKind:'recorder_card'}});
    await expect(root.query("UPDATE resources SET meta='[]'::jsonb WHERE resource_id=$1", [upload.uploadId]))
      .rejects.toMatchObject({code: '23514', constraint: 'resources_meta_object'});
    await expect(root.query('UPDATE resources SET meta=NULL WHERE resource_id=$1', [upload.uploadId]))
      .rejects.toMatchObject({code: '23502'});
    await assets.archiveRecording(user.scope,deviceId,{...input,durationMs:1},randomUUID());
    const id = first!.contentAssetId!;
    const page = await assets.listContentAssets(user.scope,undefined,undefined,bindingId);
    expect(page.items).toMatchObject([{contentAssetId:id,title:'测试.m4a',processing:{stage:'pending'}}]);
    const detail = await assets.getContentAsset(user.scope,id);
    expect(detail).toMatchObject({assetKind:'audio',processing:{stage:'pending'}});
    const synced = {recordingKey, recordedAt: null, status: 'synced', durationMs: 83500, sizeBytes: bytes.byteLength,
      contentAssetId: id, etag: detail.etag};
    expect(await assets.listRecordings(user.scope, deviceId)).toEqual({items: [synced]});
    await assets.deleteContentAsset(user.scope,id,detail.etag,randomUUID());
    const deleted = await assets.getContentAsset(user.scope,id);
    const tombstone = {...synced, status: 'deleted', etag: deleted.etag};
    expect(await assets.listRecordings(user.scope,deviceId)).toEqual({items: [tombstone]});
    expect(await assets.archiveRecording(user.scope,deviceId,input,randomUUID())).toMatchObject({status:'deleted',contentAssetId:id});
    const duplicate = await storage.createUpload(user.scope,info,randomUUID());
    await adapter.uploadPart(duplicate.uploadUrl,bytes);
    await storage.complete(user.scope,duplicate.uploadId,randomUUID());
    const tokenKey = randomUUID();
    const late = await storage.createUpload(user.scope,{...info,recordingKey:'late'},tokenKey);
    await adapter.uploadPart(late.uploadUrl,bytes);
    await storage.complete(user.scope,late.uploadId,randomUUID());
    await new RecorderBindingService(pool,config.appTokenSecret!).unbind(user.scope,bindingId,randomUUID());
    await expect(storage.playback(user.scope,late.uploadId)).rejects.toMatchObject({code:'RESOURCE_NOT_FOUND'});
    await expect(storage.recover(user.scope,late.uploadId)).rejects.toMatchObject({code:'RECORDER_BINDING_NOT_FOUND'});
    await expect(assets.archiveRecording(user.scope,deviceId,input,randomUUID())).rejects.toMatchObject({code:'RECORDER_BINDING_NOT_FOUND'});
    await expect(assets.listRecordings(user.scope,deviceId)).rejects.toMatchObject({code:'RECORDER_BINDING_NOT_FOUND'});
    const next = await bind();
    expect(next).not.toBe(bindingId);
    await expect(storage.createUpload(user.scope,{...info,recordingKey:'late'},tokenKey))
      .rejects.toMatchObject({code:'IDEMPOTENCY_CONFLICT'});
    await expect(storage.complete(user.scope,late.uploadId,randomUUID()))
      .rejects.toMatchObject({code:'RECORDER_BINDING_NOT_FOUND'});
    await expect(assets.archiveRecording(user.scope,deviceId,{sourceKind:'recorder_card',uploadId:late.uploadId,recordingKey:'late'},randomUUID()))
      .rejects.toMatchObject({code:'RECORDING_UPLOAD_MISMATCH'});
    await expect(assets.archiveRecording(user.scope,deviceId,{...input,uploadId:duplicate.uploadId},randomUUID()))
      .rejects.toMatchObject({code:'RECORDING_UPLOAD_MISMATCH'});
    await expect(assets.archiveRecording(user.scope,deviceId,input,originalRequestKey))
      .rejects.toMatchObject({code:'IDEMPOTENCY_CONFLICT'});
    await expect(assets.archiveRecording(user.scope,deviceId,input,randomUUID()))
      .rejects.toMatchObject({code:'IDEMPOTENCY_CONFLICT'});
    const fresh = await storage.createUpload(user.scope,info,randomUUID());
    expect(await uploads.get(fresh.uploadId)).toMatchObject({bindingId: next, recordingKey});
    await adapter.uploadPart(fresh.uploadUrl,bytes);
    await storage.complete(user.scope,fresh.uploadId,randomUUID());
    expect(await assets.archiveRecording(user.scope,deviceId,{...input,uploadId:fresh.uploadId},randomUUID()))
      .toMatchObject({status:'deleted',contentAssetId:id});
    expect(await databaseCounts(user.userId)).toMatchObject({resources:1,reservations:1,tasks:0});
    expect(await assets.listRecordings(user.scope,deviceId)).toEqual({items: [tombstone]});
    await expect(assets.listRecordings(stranger.scope,deviceId)).rejects.toMatchObject({code:'RECORDER_BINDING_NOT_FOUND'});
    await assets.deleteContentAsset(user.scope,id,deleted.etag,randomUUID(),true);
    const restored = await assets.getContentAsset(user.scope,id);
    expect(await assets.listRecordings(user.scope,deviceId)).toEqual({items: [{...synced, etag: restored.etag}]});
    expect((await storage.playback(user.scope,upload.uploadId)).resourceId).toBe(upload.uploadId);
    await new RecorderBindingService(pool,config.appTokenSecret!).unbind(user.scope,next,randomUUID());
    await bind(stranger.userId);
    await expect(assets.archiveRecording(user.scope,deviceId,input,randomUUID()))
      .rejects.toMatchObject({code:'RECORDER_BINDING_NOT_FOUND'});
    await expect(assets.archiveRecording(stranger.scope,deviceId,{sourceKind:'recorder_card',uploadId:late.uploadId,recordingKey:'late'},randomUUID()))
      .rejects.toMatchObject({statusCode:404});
    expect(await assets.listRecordings(stranger.scope,deviceId)).toEqual({items: []});
    expect(await databaseCounts(stranger.userId)).toMatchObject({resources:0,reservations:0,tasks:0});
  });

  it('does not complete a recorder receipt if the card is unbound during OSS completion', async () => {
    const user = await fixture(), bindingId = randomUUID(), deviceId = 'SN-' + randomUUID();
    await root.query(`INSERT INTO recorder_bindings(binding_id,user_id,device_id,model_code,transfer_mode)
      VALUES($1,$2,$3,'fixture','manual')`, [bindingId,user.userId,deviceId]);
    const upload = await storage.createUpload(user.scope,{fileName:'offline.m4a',mimeType:'audio/mp4',sizeBytes:BigInt(bytes.length),
      deviceId,recordingKey:'offline'},randomUUID());
    await adapter.uploadPart(upload.uploadUrl,bytes);
    const entered=deferred(), resume=deferred(), original=adapter.completeUpload.bind(adapter);
    const complete=vi.spyOn(adapter,'completeUpload').mockImplementationOnce(async (...args)=>{
      entered.resolve(); await resume.promise; await original(...args);
    });
    try {
      const pending=storage.complete(user.scope,upload.uploadId,randomUUID());
      await entered.promise;
      await new RecorderBindingService(pool,config.appTokenSecret!).unbind(user.scope,bindingId,randomUUID());
      resume.resolve();
      await expect(pending).rejects.toMatchObject({code:'RECORDER_BINDING_NOT_FOUND'});
      expect((await uploads.get(upload.uploadId))?.status).toBe('initiated');
      expect(await databaseCounts(user.userId)).toMatchObject({resources:0,reservations:0});
    } finally {resume.resolve();complete.mockRestore();}
  });

  it('serves failed transcription state and restores a deleted asset using the recorder manifest over HTTP', async () => {
    const user = await fixture();
    const bindingId = randomUUID(), deviceId = '00SN+/' + randomUUID(), recordingKey = '20260916170047';
    await root.query(`INSERT INTO recorder_bindings(binding_id,user_id,device_id,model_code,transfer_mode)
      VALUES($1,$2,$3,'fixture','auto')`, [bindingId,user.userId,deviceId]);
    const app = await buildApiServer({config: {...config,funAsr:undefined}});
    const headers = fixtureScopeHeaders(user.bearer);
    const base = '/api/v1/recorder-recordings';
    const sign = vi.spyOn(AliyunOssStorageAdapter.prototype, 'signUploadPart').mockImplementation(adapter.signUploadPart.bind(adapter));
    const begin = vi.spyOn(AliyunOssStorageAdapter.prototype, 'beginUpload').mockImplementation(adapter.beginUpload.bind(adapter));
    try {
      const post = (url: string, payload: object) => app.inject({method: 'POST', url, payload,
        headers: {...headers, 'x-idempotency-key': randomUUID()}});
      const file = {fileName: 'sample.m4a', mimeType: 'audio/mp4', sizeBytes: bytes.length};
      const tokenPath = '/api/v1/media/upload-token';
      for (const invalid of [{bindingId, recordingKey}, {deviceId, recordingKey, bindingId}, {deviceId}, {recordingKey},
        {deviceId: 123, recordingKey}, {deviceId: true, recordingKey}]) {
        expect((await post(tokenPath, {...file, ...invalid})).statusCode).toBe(400);
      }
      const signed = await post(tokenPath, {...file, deviceId, recordingKey});
      expect(signed.statusCode, signed.body).toBe(200);
      const upload = signed.json().data;
      expect(await uploads.get(upload.uploadId)).toMatchObject({bindingId, recordingKey, userId: user.userId});
      await adapter.uploadPart(upload.uploadUrl, bytes);
      await storage.complete(user.scope, upload.uploadId, randomUUID());
      for (const invalid of [{bindingId}, {deviceId, bindingId}, {deviceId: 123}, {deviceId: true}]) {
        expect((await post(base, {sourceKind:'recorder_card',uploadId: upload.uploadId, recordingKey, ...invalid})).statusCode).toBe(400);
      }
      for (const invalid of [0, -1, 0.5, Number.MAX_SAFE_INTEGER + 1, '83500', true, null]) {
        const response = await app.inject({method:'POST',url:base,headers:{...headers,'x-idempotency-key':randomUUID()},
          payload:{sourceKind:'recorder_card',deviceId,uploadId:upload.uploadId,recordingKey,durationMs:invalid}});
        expect(response.statusCode, JSON.stringify(invalid) + ': ' + response.body).toBe(400);
      }
      const confirmed = await app.inject({method:'POST',url:base,headers:{...headers,'x-idempotency-key':randomUUID()},payload:{sourceKind:'recorder_card',deviceId,uploadId:upload.uploadId,recordingKey}});
      expect(confirmed.statusCode,confirmed.body).toBe(200);
      expect(confirmed.json().data).toMatchObject({status:'synced',resourceId:upload.resourceId,processing:{
        stage:'failed',failedStage:'transcription',errorCode:'RECORDING_TRANSCRIPTION_UNAVAILABLE',allowedActions:['retry'],
      }});
      const listed = await app.inject({method:'GET',url:base,query:{deviceId},headers});
      expect(listed.statusCode,listed.body).toBe(200);
      expect((await root.query('SELECT meta FROM resources WHERE resource_id=$1', [upload.resourceId])).rows[0])
        .toEqual({meta:{sourceKind:'recorder_card'}});
      const page = await app.inject({method:'GET',url:'/api/v1/content-assets?bindingId='+bindingId,headers});
      expect(page.statusCode,page.body).toBe(200);
      expect(page.json().data.items).toMatchObject([{contentAssetId:confirmed.json().data.contentAssetId,originalResourceId:upload.resourceId,processing:{stage:'failed'}}]);
      const [asset] = page.json().data.items;
      const synced = {recordingKey, recordedAt: '2026-09-16 17:00:47', status: 'synced', durationMs: null,
        sizeBytes: bytes.byteLength, contentAssetId: asset.contentAssetId, etag: asset.etag};
      expect(listed.json().data).toEqual({items: [synced]});
      const detail = await app.inject({method:'GET',url:'/api/v1/content-assets/'+confirmed.json().data.contentAssetId,headers});
      expect(detail.statusCode,detail.body).toBe(200);
      expect(detail.json().data.content.resources).toMatchObject([{resourceId:upload.resourceId,usage:'original',url:expect.any(String)}]);
      const playback = await app.inject({method:'GET',url:'/api/v1/media/resources/'+upload.resourceId+'/playback',headers});
      expect(playback.statusCode,playback.body).toBe(200);
      expect(playback.json().data.resourceId).toBe(upload.resourceId);
      const stranger = await fixture();
      const denied = await app.inject({method:'GET',url:'/api/v1/media/resources/'+upload.resourceId+'/playback',headers:fixtureScopeHeaders(stranger.bearer)});
      expect(denied.statusCode).toBe(404);

      const deleted = await app.inject({method: 'DELETE', url: '/api/v1/content-assets/' + asset.contentAssetId,
        headers: {...headers, 'if-match': asset.etag, 'x-idempotency-key': randomUUID()}, payload: {}});
      expect(deleted.statusCode, deleted.body).toBe(200);
      const cardList = await app.inject({method: 'GET', url: base, query: {deviceId}, headers});
      expect(cardList.statusCode, cardList.body).toBe(200);
      const entry = cardList.json().data.items.find((item: {recordingKey: string}) => item.recordingKey === recordingKey);
      expect(entry).toEqual({...synced, status: 'deleted', etag: expect.any(String)});
      expect(entry.etag).not.toBe(asset.etag);

      const restored = await app.inject({method: 'POST', url: '/api/v1/content-assets/' + entry.contentAssetId + '/restore',
        headers: {...headers, 'if-match': entry.etag, 'x-idempotency-key': randomUUID()}, payload: {}});
      expect(restored.statusCode, restored.body).toBe(200);
      expect(restored.json().data).toMatchObject({objectId: asset.contentAssetId, changeType: 'restored'});
      const refreshed = await app.inject({method: 'GET', url: base, query: {deviceId}, headers});
      expect(refreshed.statusCode, refreshed.body).toBe(200);
      const restoredDetail = await app.inject({method: 'GET', url: '/api/v1/content-assets/' + asset.contentAssetId, headers});
      expect(restoredDetail.statusCode, restoredDetail.body).toBe(200);
      const restoredEtag = restoredDetail.json().data.etag;
      expect(restoredEtag).not.toBe(entry.etag);
      expect(restoredEtag).not.toBe(synced.etag);
      expect(refreshed.json().data).toEqual({items: [{...synced, etag: restoredEtag}]});
    } finally {sign.mockRestore(); begin.mockRestore(); await app.close();}
  });

  it('keeps admission, progress recovery and completed receipts in Redis without business database writes', async () => {
    const user = await fixture(), before = await databaseCounts(user.userId);
    const upload = await storage.createUpload(user.scope, { ...metadata, workspaceId: user.workspaceId },randomUUID());
    expect(upload.resourceId).toBe(upload.uploadId);
    expect(await storage.recover(user.scope, upload.uploadId)).toMatchObject({status:'initiated', receivedBytes:0});
    await adapter.uploadPart(upload.uploadUrl, bytes);
    expect(await storage.recover(user.scope, upload.uploadId)).toMatchObject({status:'initiated', receivedBytes:bytes.length});
    expect((await uploads.get(upload.uploadId))?.status).toBe('initiated');
    const complete = await storage.complete(user.scope, upload.uploadId, randomUUID());
    expect(complete).toEqual({ uploadId: upload.uploadId, status: 'completed', resource: {
      resourceId: upload.resourceId, fileName: metadata.fileName, mimeType: metadata.mimeType, sizeBytes: 13, sha256: null,
    } });
    expect((await storage.recover(user.scope, upload.uploadId)).status).toBe('completed');
    expect(await databaseCounts(user.userId)).toEqual(before);
    expect(await uploads.get(upload.uploadId)).toMatchObject({ status: 'completed', userId: user.userId });
    expect(await uploads.get(upload.uploadId)).not.toHaveProperty('workspaceId');
    const head = vi.spyOn(adapter, 'head').mockRejectedValue(new Error('UNEXPECTED_HEAD'));
    const read = vi.spyOn(adapter, 'read').mockRejectedValue(new Error('UNEXPECTED_FILE_READ'));
    try {
      const restarted = new StorageService(pool, config, adapter, uploads);
      await expect(restarted.complete(user.scope, upload.uploadId, randomUUID())).resolves.toEqual(complete);
      const playback = await restarted.playback(user.scope, upload.resourceId);
      expect(new URL(playback.url).pathname).toBe(`/uploads/${upload.resourceId}`);
      expect(new URL(playback.url).searchParams.get('versionId')).toBeTruthy();
      expect(new URL(playback.url).searchParams.has('response-content-type')).toBe(false);
      expect(new URL(playback.url).searchParams.get('response-content-encoding')).toBe('identity');
      expect(new URL(playback.url).searchParams.get('response-content-disposition')).toMatch(/^inline; filename=/);
      expect(playback.mimeType).toBe(metadata.mimeType);
      expect(playback.sizeBytes).toBe(bytes.length);
      expect(head).not.toHaveBeenCalled(); expect(read).not.toHaveBeenCalled();
    } finally { head.mockRestore(); read.mockRestore(); }
  });

  it('reuses a Redis idempotency receipt without extending 24-hour retention or repeating initialization', async () => {
    const user = await fixture(), key=randomUUID(), begin = vi.spyOn(adapter, 'beginUpload');
    try {
      const first = await storage.createUpload(user.scope, metadata,key), original = await uploads.get(first.uploadId);
      const second = await storage.createUpload(user.scope, metadata,key), after = await uploads.get(first.uploadId);
      expect(second.uploadId).toBe(first.uploadId); expect(begin).toHaveBeenCalledTimes(1);
      expect(original!.expiresAt - original!.createdAt).toBe(oneDay);
      expect(after!.expiresAt).toBe(original!.expiresAt);
      expect(Date.parse(first.expiresAt!) - Date.now()).toBeLessThanOrEqual(3600_000);
      expect(new URL(first.uploadUrl!).searchParams.get('partNumber')).toBe('1');
      await expect(storage.createUpload(user.scope, { ...metadata, fileName: 'renamed.txt' },key)).rejects.toMatchObject({code:'IDEMPOTENCY_CONFLICT'});
      await adapter.uploadPart(first.uploadUrl,bytes);await storage.complete(user.scope,first.uploadId,randomUUID());
      expect(await storage.createUpload(user.scope,metadata,key)).toMatchObject({resourceId:first.resourceId,uploadRequired:false,uploadUrl:null});
      expect(first.headers).not.toHaveProperty('Content-MD5');
      const other = await fixture(), separate = await storage.createUpload(other.scope, metadata,key);
      expect(separate.uploadId).not.toBe(first.uploadId);
      expect(await databaseCounts(user.userId)).toEqual({ resources: 0, reservations: 0, tasks: 0, idempotency: 0 });
    } finally { begin.mockRestore(); }
  });

  it('retains retryable admission when initialization fails, with no duplicate resource identity', async () => {
    const user = await fixture(),key=randomUUID();
    const begin = vi.spyOn(adapter, 'beginUpload').mockRejectedValueOnce(new Error('connection lost'));
    try {
      await expect(storage.createUpload(user.scope, metadata,key)).rejects.toThrow();
      const entries = await redis.keys(`${prefix}:storage:temporary:record:*`); expect(entries).toHaveLength(1);
      const stored = JSON.parse((await redis.get(entries[0]!))!) as { id: string };
      const retried = await storage.createUpload(user.scope, metadata,key);
      expect(retried.resourceId).toBe(stored.id); expect(begin).toHaveBeenCalledTimes(2);
      expect(await databaseCounts(user.userId)).toEqual({ resources: 0, reservations: 0, tasks: 0, idempotency: 0 });
    } finally { begin.mockRestore(); }
  });

  it('serializes concurrent completion and permits retry after UPLOAD_BUSY', async () => {
    const { user, upload } = await uploaded(), entered = deferred(), resume = deferred();
    const original = adapter.completeUpload.bind(adapter);
    const complete = vi.spyOn(adapter, 'completeUpload').mockImplementationOnce(async (...args) => {
      entered.resolve(); await resume.promise; await original(...args);
    });
    try {
      const pending = storage.complete(user.scope, upload.uploadId, randomUUID()); await entered.promise;
      await expect(storage.complete(user.scope, upload.uploadId, randomUUID())).rejects.toMatchObject({ code: 'UPLOAD_BUSY' });
      resume.resolve(); const result = await pending;
      await expect(storage.complete(user.scope, upload.uploadId, randomUUID())).resolves.toEqual(result);
      expect(complete).toHaveBeenCalledTimes(1);
    } finally { resume.resolve(); complete.mockRestore(); }
  });

  it('recovers cloud completion whose response was lost without publishing or uploading twice', async () => {
    const { user, upload } = await uploaded(), original = adapter.completeUpload.bind(adapter);
    const complete = vi.spyOn(adapter, 'completeUpload').mockImplementationOnce(async (...args) => {
      await original(...args); throw new Error('response lost after OSS committed');
    });
    try {
      await storage.complete(user.scope, upload.uploadId, randomUUID()).catch(() => undefined);
      await expect(new StorageService(pool, config, adapter, uploads).complete(user.scope, upload.uploadId, randomUUID())).resolves.toHaveProperty('status', 'completed');
      expect(complete).toHaveBeenCalledTimes(1);
      expect(await databaseCounts(user.userId)).toEqual({ resources: 0, reservations: 0, tasks: 0, idempotency: 0 });
    } finally { complete.mockRestore(); }
  });

  it('recovers after OSS committed but Redis could not store the completion receipt', async () => {
    const { user, upload } = await uploaded(), original = uploads.save.bind(uploads);
    const complete = vi.spyOn(adapter, 'completeUpload');
    const save = vi.spyOn(uploads, 'save').mockImplementation(async record => {
      if (record.status === 'completed') throw new Error('Redis write unavailable');
      return original(record);
    });
    try {
      await expect(storage.complete(user.scope, upload.uploadId, randomUUID())).rejects.toThrow();
      await access(`${directory}/${upload.resourceId}`);
      expect((await uploads.get(upload.uploadId))?.completionStartedAt).toEqual(expect.any(Number));
      expect(await storage.recover(user.scope, upload.uploadId)).toMatchObject({status:'initiated',receivedBytes:bytes.length});
      save.mockRestore();
      await expect(storage.complete(user.scope, upload.uploadId, randomUUID())).resolves.toHaveProperty('status', 'completed');
      expect(complete).toHaveBeenCalledTimes(1);
      expect(await databaseCounts(user.userId)).toEqual({ resources: 0, reservations: 0, tasks: 0, idempotency: 0 });
    } finally { save.mockRestore(); complete.mockRestore(); }
  });

  it('does not finish cloud uploads or claim resources when Redis state is unavailable', async () => {
    const { user, upload } = await uploaded(), complete = vi.spyOn(adapter, 'completeUpload');
    const get = vi.spyOn(uploads, 'get').mockRejectedValue(new Error('Redis unavailable'));
    try {
      await expect(storage.complete(user.scope, upload.uploadId, randomUUID())).rejects.toThrow();
      await expect(transaction(pool, tx => claims.ensure(tx, user.scope, user.workspaceId, [upload.resourceId]))).rejects.toThrow();
      expect(complete).not.toHaveBeenCalled();
      expect(await databaseCounts(user.userId)).toEqual({ resources: 0, reservations: 0, tasks: 0, idempotency: 0 });
    } finally { get.mockRestore(); complete.mockRestore(); }
  });

  it('distinguishes an absent part from an unavailable or invalid OSS response', async () => {
    const user=await fixture(), upload=await storage.createUpload(user.scope,metadata,randomUUID());
    const inspect=vi.spyOn(adapter,'inspectUploadPart');
    try {
      expect(await storage.recover(user.scope,upload.uploadId)).toMatchObject({status:'initiated',receivedBytes:0});
      inspect.mockRejectedValueOnce(Object.assign(new Error('fixture timeout'),{code:'ResponseTimeoutError'}));
      await expect(storage.recover(user.scope,upload.uploadId)).rejects.toMatchObject({statusCode:503});
      inspect.mockRejectedValueOnce(Object.assign(new Error('fixture timeout'),{code:'ResponseTimeoutError'}));
      await expect(storage.complete(user.scope,upload.uploadId,randomUUID())).rejects.toMatchObject({statusCode:503});
      await adapter.uploadPart(upload.uploadUrl,bytes);
      adapter.setPartSize(new URL(upload.uploadUrl!).searchParams.get('uploadId')!,2);
      await expect(storage.recover(user.scope,upload.uploadId)).rejects.toMatchObject({code:'UPLOAD_SIZE_MISMATCH'});
    } finally { inspect.mockRestore(); }
  });

  it('allows retrying early completion and rejects a bad part size before the cloud commit', async () => {
    const user = await fixture(), upload = await storage.createUpload(user.scope, metadata,randomUUID());
    await expect(storage.complete(user.scope, upload.uploadId, randomUUID())).rejects.toMatchObject({ code: 'UPLOAD_PART_MISSING' });
    await adapter.uploadPart(upload.uploadUrl, bytes);
    adapter.setPartSize(new URL(upload.uploadUrl!).searchParams.get('uploadId')!, 2);
    const complete = vi.spyOn(adapter, 'completeUpload');
    try {
      await expect(storage.complete(user.scope, upload.uploadId, randomUUID())).rejects.toMatchObject({ code: 'UPLOAD_SIZE_MISMATCH' });
      expect(complete).not.toHaveBeenCalled();
      await adapter.uploadPart(upload.uploadUrl, bytes);
      await expect(storage.complete(user.scope, upload.uploadId, randomUUID())).resolves.toHaveProperty('status', 'completed');
    } finally { complete.mockRestore(); }
  });

  it.each([
    { change: { contentType: 'image/png' }, code: 'UPLOAD_MIME_MISMATCH' },
    { change: { bytes: 2 }, code: 'UPLOAD_SIZE_MISMATCH' },
    { change: { uploadSessionId: randomUUID() }, code: 'UPLOAD_OBJECT_IDENTITY_MISMATCH' },
  ])('rejects incompatible final metadata instead of returning a usable receipt: $code', async ({ change, code }) => {
    const { user, upload } = await uploaded(); adapter.setHeadMetadata(upload.resourceId, change);
    await expect(storage.complete(user.scope, upload.uploadId, randomUUID())).rejects.toMatchObject({ code });
    expect((await uploads.get(upload.uploadId))?.status).not.toBe('completed');
    expect(await databaseCounts(user.userId)).toEqual({ resources: 0, reservations: 0, tasks: 0, idempotency: 0 });
  });

  it('rejects another user and workspace before object-store actions or permanent claims', async () => {
    const { user, upload } = await uploaded(true), other = await fixture();
    const head = vi.spyOn(adapter, 'head'), begin = vi.spyOn(adapter, 'beginUpload');
    try {
      await expect(storage.recover(other.scope, upload.uploadId)).rejects.toMatchObject({ code: 'UPLOAD_NOT_FOUND' });
      await expect(storage.complete(other.scope, upload.uploadId, randomUUID())).rejects.toMatchObject({ code: 'UPLOAD_NOT_FOUND' });
      await expect(storage.cancel(other.scope, upload.uploadId, randomUUID())).rejects.toMatchObject({ code: 'UPLOAD_NOT_FOUND' });
      await expect(storage.playback(other.scope, upload.resourceId)).rejects.toMatchObject({ code: 'RESOURCE_NOT_FOUND' });
      await expect(storage.complete(user.scope, upload.uploadId, randomUUID(), other.workspaceId)).rejects.toMatchObject({ code: 'WORKSPACE_NOT_FOUND' });
      await expect(transaction(pool, tx => claims.ensure(tx, other.scope, other.workspaceId, [upload.resourceId]))).rejects.toThrow();
      expect(await databaseCounts(other.userId)).toEqual({ resources: 0, reservations: 0, tasks: 0, idempotency: 0 });
      expect(head).not.toHaveBeenCalled(); expect(begin).not.toHaveBeenCalled();
    } finally { head.mockRestore(); begin.mockRestore(); }
  });

  it('uploads multiple temporary files without charging or reserving account space', async () => {
    const user = await fixture(), limited = new StorageService(pool, { ...config, storageQuotaBytes: 13 }, adapter, uploads);
    const attempts = await Promise.all([limited.createUpload(user.scope, metadata,randomUUID()), limited.createUpload(user.scope, {...metadata},randomUUID())]);
    expect(new Set(attempts.map(upload=>upload.uploadId)).size).toBe(2);
    const upload = attempts[0]!;
    await storage.cancel(user.scope, upload.uploadId, randomUUID());
    await expect(limited.createUpload(user.scope, {...metadata},randomUUID())).resolves.toHaveProperty('uploadId');
    await cleaner.sweep();
    await expect(limited.createUpload(user.scope, metadata,randomUUID())).resolves.toHaveProperty('uploadId');
    expect(await databaseCounts(user.userId)).toEqual({ resources: 0, reservations: 0, tasks: 0, idempotency: 0 });
    expect((await root.query('SELECT storage_used_bytes,storage_reserved_bytes FROM users WHERE id=$1',[user.userId])).rows[0]).toEqual({storage_used_bytes:'0',storage_reserved_bytes:'0'});
    expect(await redis.keys(`${prefix}:storage:temporary:pending:*`)).toEqual([]);
  });

  it('checks capacity only at the business claim and serializes concurrent claims without losing receipts', async () => {
    const user=await fixture(), limitedClaims=new ResourceClaims({...config,storageQuotaBytes:13},uploads);
    const candidates=await Promise.all([0,1].map(async index=>{
      const body=Buffer.from(index?'other-storage':'hello-storage');
      const upload=await storage.createUpload(user.scope,{...metadata},randomUUID());
      await adapter.uploadPart(upload.uploadUrl,body);
      await storage.complete(user.scope,upload.uploadId,randomUUID());
      return upload;
    }));
    const attempts=await Promise.allSettled(candidates.map(upload=>transaction(pool,async tx=>{
      await limitedClaims.ensure(tx,user.scope,user.workspaceId,[upload.resourceId]);
      await attachResource(tx,user.userId,upload.resourceId,'message',randomUUID(),user.workspaceId);
    })));
    expect(attempts.filter(result=>result.status==='fulfilled')).toHaveLength(1);
    expect(attempts.find(result=>result.status==='rejected')).toMatchObject({reason:{code:'STORAGE_QUOTA_EXCEEDED'}});
    expect((await root.query('SELECT storage_used_bytes,storage_reserved_bytes FROM users WHERE id=$1',[user.userId])).rows[0]).toEqual({storage_used_bytes:'13',storage_reserved_bytes:'0'});
    expect(await databaseCounts(user.userId)).toEqual({resources:1,reservations:1,tasks:0,idempotency:0});
    for(const [index,attempt] of attempts.entries()){
      const receipt=await uploads.get(candidates[index]!.uploadId);
      if(attempt.status==='fulfilled')expect(receipt).toBeUndefined();
      else expect(receipt?.status).toBe('completed');
    }
  });

  it('does not mistake a retained Redis key for a still-valid 24-hour upload receipt', async () => {
    const { user, upload } = await uploaded(true); await age(upload.uploadId);
    expect(await redis.exists(`${prefix}:storage:temporary:record:${upload.uploadId}`)).toBe(1);
    await expect(storage.complete(user.scope, upload.uploadId, randomUUID())).rejects.toThrow();
    await expect(transaction(pool, tx => claims.ensure(tx, user.scope, user.workspaceId, [upload.resourceId]))).rejects.toThrow();
    const remove = vi.spyOn(adapter, 'remove');
    try {
      await cleaner.sweep();
      expect(remove).toHaveBeenCalledWith(upload.resourceId, expect.stringMatching(/^oss-version:/));
      expect(await uploads.get(upload.uploadId)).toBeFalsy();
      await expect(access(`${directory}/${upload.resourceId}`)).rejects.toThrow();
    } finally { remove.mockRestore(); }
  });

  it('shares a resource ID across its user workspaces and maintains exact business reference counts', async () => {
    const {user,upload}=await uploaded(true),firstRef=await claim(user,upload.resourceId),workspaceId=randomUUID();
    await root.query("INSERT INTO workspaces(id,user_id,display_name,is_default,bootstrap_receipt_id) VALUES($1,$2,'Another',false,$3)",[workspaceId,user.userId,randomUUID()]);
    const repeated=await storage.createUpload(user.scope,{...metadata,fileName:'renamed.txt',workspaceId},randomUUID());
    expect(repeated.resourceId).not.toBe(upload.resourceId);expect(repeated.uploadRequired).toBe(true);
    const secondRef=randomUUID();
    const attach=()=>transaction(pool,async tx=>{
      await claims.ensure(tx,user.scope,workspaceId,[upload.resourceId]);
      await attachResource(tx,user.userId,upload.resourceId,'message',secondRef,workspaceId);
    });
    await Promise.all([attach(),attach(),attach()]);
    expect((await root.query('SELECT reference_count FROM resources WHERE resource_id=$1',[upload.resourceId])).rows[0].reference_count).toBe('2');
    expect((await root.query('SELECT storage_used_bytes FROM users WHERE id=$1',[user.userId])).rows[0].storage_used_bytes).toBe('13');
    const other=await fixture(),separate=await storage.createUpload(other.scope,metadata,randomUUID());
    expect(separate.resourceId).not.toBe(upload.resourceId);expect(separate.uploadRequired).toBe(true);
    await expect(storage.playback(other.scope,upload.resourceId)).rejects.toMatchObject({code:'RESOURCE_NOT_FOUND'});
    await transaction(pool,tx=>replaceResourceRefs(tx,user.userId,'message',firstRef,[],user.workspaceId));
    expect((await root.query('SELECT reference_count FROM resources WHERE resource_id=$1',[upload.resourceId])).rows[0].reference_count).toBe('1');
    expect((await root.query('SELECT task_id FROM storage_jobs WHERE resource_id=$1',[upload.resourceId])).rows).toEqual([]);
    await expect(transaction(pool,async tx=>{
      await replaceResourceRefs(tx,user.userId,'message',secondRef,[],workspaceId);throw new Error('BUSINESS_ROLLBACK');
    })).rejects.toThrow('BUSINESS_ROLLBACK');
    expect((await root.query('SELECT reference_count FROM resources WHERE resource_id=$1',[upload.resourceId])).rows[0].reference_count).toBe('1');
    expect((await root.query('SELECT task_id FROM storage_jobs WHERE resource_id=$1',[upload.resourceId])).rows).toEqual([]);
    await expect(storage.remove(user.scope,user.workspaceId,upload.resourceId,randomUUID())).rejects.toMatchObject({code:'RESOURCE_REFERENCED'});
    await transaction(pool,tx=>replaceResourceRefs(tx,user.userId,'message',secondRef,[],workspaceId));
    expect((await root.query('SELECT reference_count,status FROM resources WHERE resource_id=$1',[upload.resourceId])).rows[0]).toEqual({reference_count:'0',status:'deleting'});
    await transaction(pool,tx=>replaceResourceRefs(tx,user.userId,'message',secondRef,[],workspaceId));
    const jobs=(await root.query('SELECT j.task_id,t.workspace_id,t.state FROM storage_jobs j JOIN tasks t ON t.id=j.task_id WHERE j.resource_id=$1',[upload.resourceId])).rows;
    expect(jobs).toHaveLength(1);expect(jobs[0]).toMatchObject({workspace_id:null,state:'queued'});
    const engine=createTestTaskEngine(worker, 15000, { storage: new StorageJobs(worker,adapter,config) }),a=await engine.claim(jobs[0].task_id,randomUUID());
    expect(a).toBeTruthy();await engine.execute(a!);
    expect((await root.query('SELECT resource_id FROM resources WHERE resource_id=$1',[upload.resourceId])).rows).toEqual([]);
    await expect(access(`${directory}/${upload.resourceId}`)).rejects.toThrow();
    expect((await root.query('SELECT storage_used_bytes FROM users WHERE id=$1',[user.userId])).rows[0].storage_used_bytes).toBe('0');
  });

  it('cleans up a detached default resource through the regular lifecycle without deleting the shared PG original', async()=>{
    const user=await fixture();
    await transaction(pool,tx=>createDefaultContentAssets(tx,user.userId));
    const row=(await root.query(`SELECT a.content_asset_id,a.etag,r.resource_id,r.default_asset_file_id
      FROM content_assets a JOIN content_asset_resource_refs ref ON ref.content_asset_id=a.content_asset_id
      JOIN resources r ON r.resource_id=ref.resource_id WHERE a.user_id=$1 AND a.default_asset_unedited`,[user.userId])).rows[0];
    const assets=new ContentAssetService(pool,config.appTokenSecret!,config);
    await assets.updateContentAsset(user.scope,row.content_asset_id,{resourceRefs:[]},row.etag,randomUUID());
    const task=(await root.query('SELECT task_id FROM storage_jobs WHERE resource_id=$1',[row.resource_id])).rows[0];
    const remove=vi.spyOn(adapter,'remove');
    try {
      const engine=createTestTaskEngine(worker,15000,{storage:new StorageJobs(worker,adapter,config)});
      await engine.execute((await engine.claim(task.task_id,randomUUID()))!);
      expect(remove).not.toHaveBeenCalled();
      expect((await root.query('SELECT 1 FROM resources WHERE resource_id=$1',[row.resource_id])).rowCount).toBe(0);
      expect((await root.query('SELECT 1 FROM default_content_asset_files WHERE id=$1',[row.default_asset_file_id])).rowCount).toBe(1);
      expect((await root.query('SELECT storage_used_bytes FROM users WHERE id=$1',[user.userId])).rows[0].storage_used_bytes).toBe('0');
    } finally {remove.mockRestore();}
  });

  it('retries failed zero-reference deletion and rolls back the capacity release if completion cannot commit',async()=>{
    const {user,upload}=await uploaded(true),ref=await claim(user,upload.resourceId);
    await transaction(pool,tx=>replaceResourceRefs(tx,user.userId,'message',ref,[],user.workspaceId));
    const job=(await root.query('SELECT task_id FROM storage_jobs WHERE resource_id=$1',[upload.resourceId])).rows[0];
    const {rows:[object]}=await root.query('SELECT object_key,object_version FROM resources WHERE resource_id=$1',[upload.resourceId]);
    const jobs=new StorageJobs(worker,adapter,config),engine=createTestTaskEngine(worker, 15000, { storage: jobs }),a=await engine.claim(job.task_id,randomUUID());expect(a).toBeTruthy();
    const remove=vi.spyOn(adapter,'remove').mockRejectedValueOnce(new Error('OSS_UNAVAILABLE'));
    try{
      await expect(jobs.execute(a!,engine)).rejects.toMatchObject({code:'STORAGE_DELETE_UNAVAILABLE',retryable:true});
      expect((await root.query('SELECT status,reference_count FROM resources WHERE resource_id=$1',[upload.resourceId])).rows[0]).toEqual({status:'deleting',reference_count:'0'});
      expect((await root.query('SELECT completed_at FROM storage_jobs WHERE task_id=$1',[job.task_id])).rows[0].completed_at).toBeNull();
      expect((await root.query('SELECT storage_used_bytes FROM users WHERE id=$1',[user.userId])).rows[0].storage_used_bytes).toBe('13');
      await access(`${directory}/${upload.resourceId}`);
      // The object removal succeeds, but the database result transaction is interrupted.
      a!.beforeCommit=async()=>{throw new Error('INTERRUPTED_COMPLETION');};
      await expect(jobs.execute(a!,engine)).rejects.toThrow('INTERRUPTED_COMPLETION');
      expect((await root.query('SELECT status FROM resources WHERE resource_id=$1',[upload.resourceId])).rows[0].status).toBe('deleting');
      expect((await root.query('SELECT completed_at FROM storage_jobs WHERE task_id=$1',[job.task_id])).rows[0].completed_at).toBeNull();
      expect((await root.query('SELECT storage_used_bytes FROM users WHERE id=$1',[user.userId])).rows[0].storage_used_bytes).toBe('13');
      await expect(access(`${directory}/${upload.resourceId}`)).rejects.toThrow();
      await engine.fail(a!,'TASK_EXECUTION_FAILED',true);
      await root.query('UPDATE tasks SET available_at=now() WHERE id=$1',[job.task_id]);
      await engine.execute((await engine.claim(job.task_id,randomUUID()))!);
      expect((await root.query('SELECT resource_id FROM resources WHERE resource_id=$1',[upload.resourceId])).rows).toEqual([]);
      expect((await root.query('SELECT completed_at FROM storage_jobs WHERE task_id=$1',[job.task_id])).rows[0].completed_at).toBeInstanceOf(Date);
      expect((await root.query('SELECT storage_used_bytes FROM users WHERE id=$1',[user.userId])).rows[0].storage_used_bytes).toBe('0');
      expect(await jobs.execute(a!,engine)).toBe(false);
      expect(remove).toHaveBeenCalledTimes(3);
      expect(remove.mock.calls.every(([key,version])=>key===object.object_key&&version===object.object_version)).toBe(true);
      expect((await root.query('SELECT state FROM tasks WHERE id=$1',[job.task_id])).rows[0].state).toBe('succeeded');
      expect(await engine.claim(job.task_id,randomUUID())).toBeNull();
      await expect(storage.playback(user.scope,upload.resourceId)).rejects.toMatchObject({code:'RESOURCE_NOT_FOUND'});
    }finally{remove.mockRestore();}
  });

  it('recovers an old completed deletion receipt through the original audited task',async()=>{
    const {user,upload}=await uploaded(true),ref=await claim(user,upload.resourceId);
    await transaction(pool,tx=>replaceResourceRefs(tx,user.userId,'message',ref,[],user.workspaceId));
    const {rows:[job]}=await root.query('SELECT task_id FROM storage_jobs WHERE resource_id=$1',[upload.resourceId]);
    // A pre-upgrade worker committed the resource transaction separately from the task.
    const {rows:[object]}=await root.query('SELECT object_key,object_version FROM resources WHERE resource_id=$1',[upload.resourceId]);
    await adapter.remove(object.object_key,object.object_version);
    await transaction(root,async tx=>{
      await tx.query('DELETE FROM resources WHERE resource_id=$1',[upload.resourceId]);
      await tx.query("UPDATE storage_reservations SET status='released' WHERE resource_key=$1",['resource:'+upload.resourceId]);
      await tx.query('UPDATE users SET storage_used_bytes=0 WHERE id=$1',[user.userId]);
      await tx.query('UPDATE storage_jobs SET completed_at=now() WHERE task_id=$1',[job.task_id]);
      await tx.query("UPDATE tasks SET state='failed',attempt_no=3,error_code='ATTEMPTS_EXHAUSTED',retryable=true WHERE id=$1",[job.task_id]);
      await tx.query("UPDATE task_outbox SET status='superseded' WHERE task_id=$1",[job.task_id]);
    });
    const admin=poolFor({...config,role:'admin',databaseUrl:process.env.TEST_DATABASE_ADMIN_URL!});
    const remove=vi.spyOn(adapter,'remove');
    try {
      const tasks=new TaskService(admin,'fixture-admin-secret-'.repeat(3));
      await tasks.adminRetry({adminId:randomUUID(),sessionId:randomUUID(),username:'fixture',role:'superadmin'},job.task_id,randomUUID(),'recover recorded deletion','trace');
      const engine=createTestTaskEngine(worker,15000,{storage:new StorageJobs(worker,adapter,config)});
      await engine.execute((await engine.claim(job.task_id,randomUUID()))!);
      expect(remove).not.toHaveBeenCalled();
      expect((await root.query('SELECT state FROM tasks WHERE id=$1',[job.task_id])).rows[0].state).toBe('succeeded');
      expect((await root.query('SELECT storage_used_bytes FROM users WHERE id=$1',[user.userId])).rows[0].storage_used_bytes).toBe('0');
    } finally {remove.mockRestore();await admin.end();}
  });

  it('commits the last deletion attempt, the capacity release and the task result together',async()=>{
    const {user,upload}=await uploaded(true),ref=await claim(user,upload.resourceId);
    await transaction(pool,tx=>replaceResourceRefs(tx,user.userId,'message',ref,[],user.workspaceId));
    const {rows:[job]}=await root.query('SELECT task_id FROM storage_jobs WHERE resource_id=$1',[upload.resourceId]);
    await root.query('UPDATE tasks SET max_attempts=1 WHERE id=$1',[job.task_id]);
    const jobs=new StorageJobs(worker,adapter,config),engine=createTestTaskEngine(worker,15000,{storage:jobs});
    const attempt=(await engine.claim(job.task_id,randomUUID()))!;
    const scheduler=poolFor({...config,role:'scheduler',databaseUrl:process.env.TEST_DATABASE_SCHEDULER_URL!});
    const remove=vi.spyOn(adapter,'remove');
    try {
      // Run the storage handler, then lose the process before it can return to the queue.
      await jobs.execute(attempt,engine);
      await root.query("UPDATE tasks SET lease_until=clock_timestamp()-interval '2 seconds' WHERE id=$1 AND state='running'",[job.task_id]);
      expect((await createTaskScheduler(scheduler,{publish:async()=>{}}).recover()).failures).toEqual([]);
      const {rows:[result]}=await root.query(`SELECT t.state,j.completed_at,u.storage_used_bytes,
        (SELECT count(*)::int FROM task_results WHERE task_id=t.id) AS results,
        (SELECT state FROM task_attempts WHERE task_id=t.id AND attempt_no=t.attempt_no) AS attempt_state
        FROM tasks t JOIN storage_jobs j ON j.task_id=t.id JOIN users u ON u.id=t.user_id WHERE t.id=$1`,[job.task_id]);
      expect(result).toMatchObject({state:'succeeded',completed_at:expect.any(Date),storage_used_bytes:'0',results:1,attempt_state:'succeeded'});
      expect(await engine.claim(job.task_id,randomUUID())).toBeNull();
      expect(remove).toHaveBeenCalledTimes(1);
    } finally { remove.mockRestore(); await scheduler.end(); }
  });

  it('reports exhausted deletion and allows a bounded, audited retry of the original task',async()=>{
    const {user,upload}=await uploaded(true),ref=await claim(user,upload.resourceId);
    await transaction(pool,tx=>replaceResourceRefs(tx,user.userId,'message',ref,[],user.workspaceId));
    const {rows:[job]}=await root.query('SELECT task_id FROM storage_jobs WHERE resource_id=$1',[upload.resourceId]);
    const deleteKey=randomUUID();
    const pending=await storage.remove(user.scope,user.workspaceId,upload.resourceId,deleteKey);
    const engine=createTestTaskEngine(worker,15000,{storage:new StorageJobs(worker,adapter,config)});
    const remove=vi.spyOn(adapter,'remove').mockRejectedValue(new Error('OSS_UNAVAILABLE'));
    try {
      for(let i=0;i<3;i++){
        await root.query("UPDATE tasks SET available_at=now() WHERE id=$1",[job.task_id]);
        const attempt=(await engine.claim(job.task_id,randomUUID()))!;
        try { await engine.execute(attempt); throw new Error('EXPECTED_DELETE_FAILURE'); }
        catch (error) {
          const failure=error as {code?:string;retryable?:boolean};
          expect(failure).toMatchObject({code:'STORAGE_DELETE_UNAVAILABLE',retryable:true});
          await engine.fail(attempt,failure.code!,true);
        }
      }
      expect((await root.query('SELECT state,attempt_no FROM tasks WHERE id=$1',[job.task_id])).rows[0]).toEqual({state:'failed',attempt_no:3});
      await expect(storage.remove(user.scope,user.workspaceId,upload.resourceId,deleteKey)).resolves.toEqual(pending);
      await expect(storage.remove(user.scope,user.workspaceId,upload.resourceId,randomUUID())).rejects.toMatchObject({statusCode:503});
      expect((await root.query('SELECT storage_used_bytes FROM users WHERE id=$1',[user.userId])).rows[0].storage_used_bytes).toBe('13');
    } finally { remove.mockRestore(); }
    const admin=poolFor({...config,role:'admin',databaseUrl:process.env.TEST_DATABASE_ADMIN_URL!});
    try {
      const tasks=new TaskService(admin,'fixture-admin-secret-'.repeat(3)),adminScope={adminId:randomUUID(),sessionId:randomUUID(),username:'fixture',role:'superadmin' as const},key=randomUUID();
      const retry=()=>tasks.adminRetry(adminScope,job.task_id,key,'retry object deletion','trace');
      const [accepted,replayed]=await Promise.all([retry(),retry()]);
      expect(replayed).toEqual(accepted);
      expect(accepted.task).toMatchObject({taskId:job.task_id,state:'queued'});
      await expect(tasks.adminRetry(adminScope,job.task_id,randomUUID(),'duplicate','trace')).rejects.toMatchObject({code:'TASK_RETRY_NOT_ALLOWED'});
      expect((await root.query("SELECT count(*)::int n FROM task_outbox WHERE task_id=$1 AND status IN ('pending','delivering')",[job.task_id])).rows[0].n).toBe(1);
      expect((await root.query("SELECT count(*)::int n FROM admin_audit_events WHERE target_id=$1 AND action='task.retry'",[job.task_id])).rows[0].n).toBe(1);
      const next=(await engine.claim(job.task_id,randomUUID()))!;
      await engine.execute(next);
      expect((await root.query('SELECT state,attempt_no FROM tasks WHERE id=$1',[job.task_id])).rows[0]).toEqual({state:'succeeded',attempt_no:4});
      expect((await root.query('SELECT storage_used_bytes FROM users WHERE id=$1',[user.userId])).rows[0].storage_used_bytes).toBe('0');
      expect((await root.query('SELECT count(*)::int n FROM storage_jobs WHERE resource_id=$1',[upload.resourceId])).rows[0].n).toBe(1);
    } finally { await admin.end(); }
  });

  it.each([{status:403,attempts:1,error:'STORAGE_DELETE_REJECTED',limit:'TASK_RETRY_NOT_ALLOWED'},
    {status:503,attempts:9,error:'STORAGE_DELETE_UNAVAILABLE',limit:'TASK_ATTEMPT_LIMIT'}])(
    'does not re-drive a permanent deletion rejection or an exhausted lifetime budget ($status)',async ({status,attempts,error,limit})=>{
    const {user,upload}=await uploaded(true);
    await transaction(pool,tx=>claims.ensure(tx,user.scope,user.workspaceId,[upload.resourceId]));
    await storage.remove(user.scope,user.workspaceId,upload.resourceId,randomUUID());
    const {rows:[job]}=await root.query('SELECT task_id FROM storage_jobs WHERE resource_id=$1',[upload.resourceId]);
    await expect(new TaskService(pool,config.appTokenSecret!).mutate(user.scope,job.task_id,'cancel',randomUUID(),{}))
      .rejects.toMatchObject({code:'TASK_CANCEL_NOT_ALLOWED'});
    await root.query('UPDATE tasks SET attempt_no=$2,max_attempts=$3 WHERE id=$1',[job.task_id,attempts-1,attempts===1?3:9]);
    const engine=createTestTaskEngine(worker,15000,{storage:new StorageJobs(worker,adapter,config)});
    const remove=vi.spyOn(adapter,'remove').mockRejectedValue(Object.assign(new Error('fixture refusal'),{status}));
    const admin=poolFor({...config,role:'admin',databaseUrl:process.env.TEST_DATABASE_ADMIN_URL!});
    try{
      const attempt=(await engine.claim(job.task_id,randomUUID()))!;
      await expect(engine.execute(attempt)).rejects.toMatchObject({code:error,retryable:status!==403});
      await engine.fail(attempt,error,status!==403);
      expect((await root.query('SELECT state,attempt_no,retryable FROM tasks WHERE id=$1',[job.task_id])).rows[0])
        .toEqual({state:'failed',attempt_no:attempts,retryable:status!==403});
      const tasks=new TaskService(admin,'fixture-admin-secret-'.repeat(3));
      await expect(tasks.adminRetry({adminId:randomUUID(),sessionId:randomUUID(),username:'fixture',role:'superadmin'},job.task_id,randomUUID(),'retry deletion','trace'))
        .rejects.toMatchObject({code:limit});
      expect(remove).toHaveBeenCalledTimes(1);
      expect((await root.query('SELECT storage_used_bytes FROM users WHERE id=$1',[user.userId])).rows[0].storage_used_bytes).toBe('13');
    }finally{remove.mockRestore();await admin.end();}
  });

  it('does not deduplicate identical bytes across independent uploads by the same user',async()=>{
    const {user,upload}=await uploaded(true);await claim(user,upload.resourceId);
    const second=await storage.createUpload(user.scope,metadata,randomUUID());
    expect(second.resourceId).not.toBe(upload.resourceId);expect(second.uploadRequired).toBe(true);
    expect(second.headers).not.toHaveProperty('Content-MD5');
    await adapter.uploadPart(second.uploadUrl,bytes);await storage.complete(user.scope,second.uploadId,randomUUID());
    await claim(user,second.resourceId);
    const files=(await root.query('SELECT resource_id,reference_count,sha256 FROM resources WHERE user_id=$1',[user.userId])).rows;
    expect(files).toHaveLength(2);expect(files.every(row=>row.reference_count==='1'&&row.sha256===null)).toBe(true);
    expect((await root.query('SELECT storage_used_bytes FROM users WHERE id=$1',[user.userId])).rows[0].storage_used_bytes).toBe('26');
  });

  it('cancels a live multipart session without a durable business task and invalidates the old part URL', async () => {
    const { user, upload } = await uploaded(), key = randomUUID();
    await expect(storage.cancel(user.scope, upload.uploadId, key)).resolves.toEqual({ uploadId: upload.uploadId, status: 'cancel_pending' });
    await expect(storage.cancel(user.scope, upload.uploadId, key)).resolves.toEqual({ uploadId: upload.uploadId, status: 'cancel_pending' });
    await cleaner.sweep();
    expect(await uploads.get(upload.uploadId)).toBeFalsy();
    await expect(adapter.uploadPart(upload.uploadUrl, bytes)).rejects.toMatchObject({ code: 'STORAGE_UPLOAD_NOT_FOUND' });
    expect(await databaseCounts(user.userId)).toEqual({ resources: 0, reservations: 0, tasks: 0, idempotency: 0 });
  });

  it('retains cleanup state after an object-store failure and retries safely', async () => {
    const { user, upload } = await uploaded(true); await storage.cancel(user.scope, upload.uploadId, randomUUID());
    const remove = vi.spyOn(adapter, 'remove').mockRejectedValueOnce(new Error('provider unavailable'));
    try {
      const failed = await cleaner.sweep(); expect(failed.failures).toHaveLength(1);
      expect(await uploads.get(upload.uploadId)).toBeTruthy(); await access(`${directory}/${upload.resourceId}`);
      // Advance only this fixture's retry index; production backs off failures for 60 seconds.
      await redis.zadd(`${prefix}:storage:temporary:due`, 0, upload.uploadId);
      await cleaner.sweep(); expect(await uploads.get(upload.uploadId)).toBeFalsy();
      await expect(access(`${directory}/${upload.resourceId}`)).rejects.toThrow();
    } finally { remove.mockRestore(); }
  });

  it('retains an unknown completion result instead of assuming NoSuchUpload plus HEAD absence means cleaned', async () => {
    const { user, upload } = await uploaded();
    const complete = vi.spyOn(adapter, 'completeUpload').mockImplementationOnce(async (key, uploadId) => {
      // OSS has consumed the upload ID, but the final object is not yet observable.
      await adapter.abortUpload(key, uploadId); throw new Error('cloud completion outcome unknown');
    });
    try { await expect(storage.complete(user.scope, upload.uploadId, randomUUID())).rejects.toThrow(); }
    finally { complete.mockRestore(); }
    await storage.cancel(user.scope, upload.uploadId, randomUUID());
    const result = await cleaner.sweep(); expect(result.failures).toHaveLength(1);
    expect(await uploads.get(upload.uploadId)).toBeTruthy();
    expect((await root.query('SELECT storage_used_bytes,storage_reserved_bytes FROM users WHERE id=$1',[user.userId])).rows[0]).toEqual({storage_used_bytes:'0',storage_reserved_bytes:'0'});
    expect(await databaseCounts(user.userId)).toEqual({ resources: 0, reservations: 0, tasks: 0, idempotency: 0 });
  });

  it('creates the permanent resource, occupancy and reference only inside the business transaction', async () => {
    const { user, upload } = await uploaded(true);
    await claim(user, upload.resourceId);
    expect((await root.query('SELECT user_id,size_bytes,status FROM resources WHERE resource_id=$1', [upload.resourceId])).rows[0]).toEqual({ user_id: user.userId, size_bytes: '13', status: 'ready' });
    expect((await root.query('SELECT status,confirmed_bytes FROM storage_reservations WHERE user_id=$1', [user.userId])).rows).toEqual([{ status: 'confirmed', confirmed_bytes: '13' }]);
    expect((await root.query('SELECT storage_used_bytes,storage_reserved_bytes FROM users WHERE id=$1',[user.userId])).rows[0]).toEqual({storage_used_bytes:'13',storage_reserved_bytes:'0'});
    expect((await root.query('SELECT count(*)::int n FROM resource_refs WHERE resource_id=$1', [upload.resourceId])).rows[0].n).toBe(1);
    await claim(user, upload.resourceId);
    expect((await root.query('SELECT count(*)::int n FROM resources WHERE resource_id=$1', [upload.resourceId])).rows[0].n).toBe(1);
    expect((await root.query('SELECT count(*)::int n FROM storage_reservations WHERE user_id=$1', [user.userId])).rows[0].n).toBe(1);
    expect((await root.query('SELECT storage_used_bytes FROM users WHERE id=$1',[user.userId])).rows[0].storage_used_bytes).toBe('13');
    expect((await root.query("SELECT kind FROM tasks WHERE user_id=$1", [user.userId])).rows).toEqual([]);
    expect(await uploads.get(upload.uploadId)).toBeFalsy();
  });

  it('registers every distinct file and its matching reservation in one claim', async () => {
    const {user, upload} = await uploaded(true);
    const other = await storage.createUpload(user.scope, {...metadata, fileName: 'second.txt'}, randomUUID());
    await adapter.uploadPart(other.uploadUrl, Buffer.from('other-storage'));
    await storage.complete(user.scope, other.uploadId, randomUUID());
    const ids = [other.resourceId, upload.resourceId, other.resourceId];
    await transaction(pool, tx => claims.ensure(tx, user.scope, user.workspaceId, ids));
    const {rows} = await root.query(`SELECT r.resource_id,r.size_bytes,s.confirmed_bytes FROM resources r
      JOIN storage_reservations s ON s.resource_key='resource:'||r.resource_id AND s.user_id=r.user_id
      WHERE r.user_id=$1 AND s.status='confirmed' ORDER BY r.resource_id`, [user.userId]);
    expect(rows).toEqual([...new Set(ids)].sort().map(resource_id => ({resource_id, size_bytes:'13', confirmed_bytes:'13'})));
    expect((await root.query('SELECT storage_used_bytes FROM users WHERE id=$1',[user.userId])).rows[0].storage_used_bytes).toBe('26');
  });

  it('rolls back resource registration with a failed business mutation and keeps the temporary receipt reusable', async () => {
    const { user, upload } = await uploaded(true), before = await databaseCounts(user.userId);
    await expect(transaction(pool, async tx => {
      await claims.ensure(tx, user.scope, user.workspaceId, [upload.resourceId]);
      await attachResource(tx, user.userId, upload.resourceId, 'message', randomUUID(), user.workspaceId);
      throw new Error('BUSINESS_MUTATION_REJECTED');
    })).rejects.toThrow('BUSINESS_MUTATION_REJECTED');
    expect(await databaseCounts(user.userId)).toEqual(before);
    expect((await root.query('SELECT storage_used_bytes FROM users WHERE id=$1',[user.userId])).rows[0].storage_used_bytes).toBe('0');
    expect((await uploads.get(upload.uploadId))?.status).toBe('completed');
    expect((await root.query('SELECT count(*)::int n FROM resource_refs WHERE resource_id=$1', [upload.resourceId])).rows[0].n).toBe(0);
    await claim(user, upload.resourceId);
  });

  it('never double-counts or deletes a claimed object when Redis acknowledgement was lost', async () => {
    const { user, upload } = await uploaded(true);
    const forget = vi.spyOn(uploads, 'forget').mockRejectedValueOnce(new Error('Redis acknowledgement lost'));
    try {
      await claim(user, upload.resourceId);
      expect(forget).toHaveBeenCalledWith(upload.resourceId);
    } finally { forget.mockRestore(); }
    // The retained Redis receipt is not an additional capacity charge. A second
    // 13-byte file can still be claimed inside this user's 26-byte formal quota.
    expect(await uploads.get(upload.uploadId)).toBeTruthy();
    const limitedConfig={...config,storageQuotaBytes:26}, limited=new StorageService(pool,limitedConfig,adapter,uploads);
    const nextBytes=Buffer.from('other-storage');
    const next=await limited.createUpload(user.scope,{...metadata},randomUUID());
    await adapter.uploadPart(next.uploadUrl,nextBytes);
    await limited.complete(user.scope,next.uploadId,randomUUID());
    await transaction(pool,async tx=>{
      await new ResourceClaims(limitedConfig,uploads).ensure(tx,user.scope,user.workspaceId,[next.resourceId]);
      await attachResource(tx,user.userId,next.resourceId,'message',randomUUID(),user.workspaceId);
    });
    expect((await root.query('SELECT storage_used_bytes FROM users WHERE id=$1',[user.userId])).rows[0].storage_used_bytes).toBe('26');
    expect(await uploads.get(next.uploadId)).toBeUndefined();
    expect(await uploads.get(upload.uploadId)).toBeTruthy();
    await age(upload.uploadId);
    const remove = vi.spyOn(adapter, 'remove'), abort = vi.spyOn(adapter, 'abortUpload');
    try {
      await cleaner.sweep(); expect(await uploads.get(upload.uploadId)).toBeFalsy();
      expect(remove).not.toHaveBeenCalled(); expect(abort).not.toHaveBeenCalled();
      await access(`${directory}/${upload.resourceId}`);
      const link = await storage.playback(user.scope, upload.resourceId); expect(link.resourceId).toBe(upload.resourceId);
      await claim(user, upload.resourceId);
      expect((await root.query('SELECT count(*)::int n FROM storage_reservations WHERE user_id=$1', [user.userId])).rows[0].n).toBe(2);
      expect((await root.query('SELECT storage_used_bytes FROM users WHERE id=$1',[user.userId])).rows[0].storage_used_bytes).toBe('26');
    } finally { remove.mockRestore(); abort.mockRestore(); }
  });

  it('releases formal space once after confirmed deletion so a waiting business claim can retry', async () => {
    const {user,upload}=await uploaded(true);
    await claim(user,upload.resourceId);
    const limited=new StorageService(pool,{...config,storageQuotaBytes:13},adapter,uploads);
    const nextBytes=Buffer.from('other-storage');
    const next=await limited.createUpload(user.scope,{...metadata},randomUUID());
    await adapter.uploadPart(next.uploadUrl,nextBytes);
    await limited.complete(user.scope,next.uploadId,randomUUID());
    const limitedClaims=new ResourceClaims({...config,storageQuotaBytes:13},uploads);
    const claimNext=()=>transaction(pool,async tx=>{
      await limitedClaims.ensure(tx,user.scope,user.workspaceId,[next.resourceId]);
      await attachResource(tx,user.userId,next.resourceId,'message',randomUUID(),user.workspaceId);
    });
    await expect(claimNext()).rejects.toMatchObject({code:'STORAGE_QUOTA_EXCEEDED'});
    expect((await uploads.get(next.uploadId))?.status).toBe('completed');
    await transaction(pool,async tx=>{const refs=(await tx.query('SELECT ref_kind,ref_id_external,workspace_id FROM resource_refs WHERE resource_id=$1',[upload.resourceId])).rows;for(const r of refs)await replaceResourceRefs(tx,user.userId,r.ref_kind,r.ref_id_external,[],r.workspace_id);});
    await storage.remove(user.scope,user.workspaceId,upload.resourceId,randomUUID());
    expect((await root.query('SELECT storage_used_bytes FROM users WHERE id=$1',[user.userId])).rows[0].storage_used_bytes).toBe('13');
    const task=(await root.query("SELECT task_id FROM storage_jobs WHERE resource_id=$1 AND operation='delete'",[upload.resourceId])).rows[0];
    const engine=createTestTaskEngine(worker, 15000, { storage: new StorageJobs(worker,adapter,config) });
    const attempt=await engine.claim(task.task_id,randomUUID());expect(attempt).toBeTruthy();
    const remove=vi.spyOn(adapter,'remove');
    try{
      const changedBucket={...config,storageAliyunOss:{...config.storageAliyunOss!,bucket:'different-bucket'}};
      await expect(new StorageJobs(worker,adapter,changedBucket).execute(attempt!,engine)).rejects.toMatchObject({code:'RESOURCE_STORAGE_MISMATCH',retryable:false});
      expect(remove).not.toHaveBeenCalled();
      expect((await root.query('SELECT storage_used_bytes FROM users WHERE id=$1',[user.userId])).rows[0].storage_used_bytes).toBe('13');
    }finally{remove.mockRestore();}
    await engine.execute(attempt!);
    expect((await root.query('SELECT storage_used_bytes FROM users WHERE id=$1',[user.userId])).rows[0].storage_used_bytes).toBe('0');
    expect(await engine.claim(task.task_id,randomUUID())).toBeNull();
    await expect(storage.remove(user.scope,user.workspaceId,upload.resourceId,randomUUID())).rejects.toMatchObject({code:'RESOURCE_NOT_FOUND'});
    expect((await root.query('SELECT storage_used_bytes FROM users WHERE id=$1',[user.userId])).rows[0].storage_used_bytes).toBe('0');
    await expect(adapter.uploadPart(upload.uploadUrl,bytes)).rejects.toMatchObject({code:'STORAGE_UPLOAD_NOT_FOUND'});
    await claimNext();
    expect(await uploads.get(next.uploadId)).toBeUndefined();
    expect((await root.query('SELECT storage_used_bytes FROM users WHERE id=$1',[user.userId])).rows[0].storage_used_bytes).toBe('13');
  });

  it('serializes temporary cleanup with a committing business claim', async () => {
    const { user, upload } = await uploaded(true), inserted = deferred(), commit = deferred();
    const claiming = transaction(pool, async tx => {
      await claims.ensure(tx, user.scope, user.workspaceId, [upload.resourceId]);
      inserted.resolve(); await commit.promise;
      await attachResource(tx, user.userId, upload.resourceId, 'message', randomUUID(), user.workspaceId);
    });
    await inserted.promise; await age(upload.uploadId);
    const remove = vi.spyOn(adapter, 'remove');
    try {
      const cleaning = cleaner.sweep(); commit.resolve(); await Promise.all([claiming, cleaning]);
      expect(remove).not.toHaveBeenCalled(); await access(`${directory}/${upload.resourceId}`);
      expect((await root.query('SELECT status FROM resources WHERE resource_id=$1', [upload.resourceId])).rows[0].status).toBe('ready');
    } finally { commit.resolve(); remove.mockRestore(); }
  });

  it('does not re-create a deleted temporary object when the former part URL is replayed', async () => {
    const { user, upload } = await uploaded(true); await storage.cancel(user.scope, upload.uploadId, randomUUID()); await cleaner.sweep();
    await expect(adapter.uploadPart(upload.uploadUrl, bytes)).rejects.toMatchObject({ code: 'STORAGE_UPLOAD_NOT_FOUND' });
    await expect(access(`${directory}/${upload.resourceId}`)).rejects.toThrow();
  });

  it('rejects unsupported storage drivers before allocating temporary upload state', async () => {
    const user = await fixture();
    for (const storageDriver of ['local', 's3'] as const) {
      const service = new StorageService(pool, { ...config, storageDriver }, adapter, uploads);
      await expect(service.createUpload(user.scope, metadata,randomUUID())).rejects.toMatchObject({ code: 'DIRECT_UPLOAD_NOT_CONFIGURED' });
    }
    expect(await redis.keys(`${prefix}:storage:temporary:record:*`)).toHaveLength(0);
  });

  it('returns the verified playback size before and after the resource is claimed', async () => {
    const { user, upload } = await uploaded(true);
    const app = await buildApiServer({ config });
    const url = `/api/v1/media/resources/${upload.resourceId}/playback`;
    const headers = fixtureScopeHeaders(user.bearer);
    try {
      const temporary = await app.inject({ url, headers });
      expect(temporary.statusCode, temporary.body).toBe(200);
      expect(temporary.headers['cache-control']).toBe('no-store');
      expect(temporary.json().data).toMatchObject({ resourceId: upload.resourceId, sizeBytes: bytes.length });

      await claim(user, upload.resourceId);
      expect(await uploads.get(upload.resourceId)).toBeUndefined();
      const claimed = await app.inject({ url, headers });
      expect(claimed.statusCode, claimed.body).toBe(200);
      expect(claimed.headers['cache-control']).toBe('no-store');
      expect(claimed.json().data).toMatchObject({ resourceId: upload.resourceId, sizeBytes: bytes.length });
    } finally { await app.close(); }
  });

  it('provides a generic metadata-only HTTP contract and never accepts a file-body proxy request', async () => {
    const user = await fixture();
    const spies = [
      vi.spyOn(AliyunOssStorageAdapter.prototype, 'beginUpload').mockImplementation(adapter.beginUpload.bind(adapter)),
      vi.spyOn(AliyunOssStorageAdapter.prototype, 'signUploadPart').mockImplementation(adapter.signUploadPart.bind(adapter)),
      vi.spyOn(AliyunOssStorageAdapter.prototype, 'inspectUploadPart').mockImplementation(adapter.inspectUploadPart.bind(adapter)),
      vi.spyOn(AliyunOssStorageAdapter.prototype, 'completeUpload').mockImplementation(adapter.completeUpload.bind(adapter)),
      vi.spyOn(AliyunOssStorageAdapter.prototype, 'abortUpload').mockImplementation(adapter.abortUpload.bind(adapter)),
      vi.spyOn(AliyunOssStorageAdapter.prototype, 'head').mockImplementation(adapter.head.bind(adapter)),
      vi.spyOn(AliyunOssStorageAdapter.prototype, 'stat').mockRejectedValue(new Error('UNEXPECTED_INSPECTION')),
      vi.spyOn(AliyunOssStorageAdapter.prototype, 'read').mockRejectedValue(new Error('UNEXPECTED_FILE_READ')),
    ];
    const app = await buildApiServer({ config });
    try {
      const headers = { ...fixtureScopeHeaders(user.bearer), 'x-idempotency-key': randomUUID() };
      const init = await app.inject({ method: 'POST', url: '/api/v1/media/upload-token', headers, payload: { ...metadata, sizeBytes: 13, workspaceId: user.workspaceId } });
      expect(init.statusCode, init.body).toBe(200); expect(init.headers['cache-control']).toBe('no-store');
      const upload = init.json().data;
      expect(upload.uploadId).toBe(upload.resourceId);
      expect(new URL(upload.uploadUrl!).searchParams.get('partNumber')).toBe('1');
      expect(upload.headers).toMatchObject({ 'Content-Type': 'text/plain', 'Content-Length': '13' });
      for (const unsupported of [{contentMd5:'a'.repeat(32)}, { sha256: '0'.repeat(64) }, { sourceScene: 'note_import' }, { durationSeconds: 23 }, { distillToDigitalTwin: true }]) {
        const result = await app.inject({ method: 'POST', url: '/api/v1/media/upload-token', headers: { ...headers, 'x-idempotency-key': randomUUID() }, payload: { ...metadata, sizeBytes: 13, ...unsupported } });
        expect(result.statusCode, result.body).toBe(400);
      }
      const proxy = await app.inject({ method: 'PUT', url: `/api/v1/media/uploads/${upload.uploadId}/object`, headers: { ...fixtureScopeHeaders(user.bearer), 'content-type': 'text/plain' }, payload: bytes });
      expect(proxy.statusCode).toBe(404);
      const get = () => app.inject({url: `/api/v1/media/uploads/${upload.uploadId}`, headers: fixtureScopeHeaders(user.bearer)});
      const complete = () => app.inject({method:'POST',url:`/api/v1/media/uploads/${upload.uploadId}/complete`,headers:{...headers,'x-idempotency-key':randomUUID()},payload:{}});
      expect((await get()).json().data).toMatchObject({status:'initiated',receivedBytes:0});
      const early = await complete();
      expect(early.statusCode,early.body).toBe(409);
      expect(early.json().error).toMatchObject({code:'UPLOAD_PART_MISSING',retryable:true});
      vi.mocked(AliyunOssStorageAdapter.prototype.inspectUploadPart).mockRejectedValueOnce(new Error('fixture timeout'));
      const unavailable = await get();
      expect(unavailable.statusCode,unavailable.body).toBe(503);
      expect(unavailable.json().error).toMatchObject({code:'UPLOAD_CONFIRMATION_UNAVAILABLE',retryable:true});
      vi.mocked(AliyunOssStorageAdapter.prototype.inspectUploadPart).mockRejectedValueOnce(Object.assign(new Error('missing remote upload'),{code:'STORAGE_UPLOAD_NOT_FOUND'}));
      const expired = await get();
      expect(expired.statusCode,expired.body).toBe(410);
      expect(expired.json().error).toMatchObject({code:'UPLOAD_TOKEN_EXPIRED',retryable:false});
      await adapter.uploadPart(upload.uploadUrl, bytes, upload.headers);
      expect((await get()).json().data).toMatchObject({status:'initiated',receivedBytes:bytes.length});
      const done = await app.inject({ method: 'POST', url: `/api/v1/media/uploads/${upload.uploadId}/complete`, headers: { ...headers, 'x-idempotency-key': randomUUID() }, payload: {} });
      expect(done.statusCode, done.body).toBe(200); expect(done.json().data.resource).toEqual({ resourceId: upload.resourceId, fileName: metadata.fileName, mimeType: metadata.mimeType, sizeBytes: 13, sha256: null });
      expect(await databaseCounts(user.userId)).toEqual({ resources: 0, reservations: 0, tasks: 0, idempotency: 0 });
      const cancel = await app.inject({ method: 'POST', url: `/api/v1/media/uploads/${upload.uploadId}/cancel`, headers: { ...headers, 'x-idempotency-key': randomUUID() }, payload: {} });
      expect(cancel.statusCode, cancel.body).toBe(200); expect(cancel.json().data.status).toBe('cancel_pending');
    } finally { await app.close(); for (const spy of spies) spy.mockRestore(); }
  });
});
