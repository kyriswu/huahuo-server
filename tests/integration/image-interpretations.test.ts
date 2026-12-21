import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../../src/db/migrate.js';
import { poolFor } from '../../src/plugins/dependencies.js';
import { createImageInterpretations } from '../../src/modules/image-interpretations/service.js';
import { StorageService } from '../../src/modules/storage/service.js';
import { loadTestConfig } from '../sms-fixture.js';
import { mockOssUploadConfig, testOssConfig } from '../support/oss-upload.js';
import { insertFixtureSession, insertFixtureUser, testJwtEnv } from './jwt-fixture.js';

const database = process.env.TEST_DATABASE_MIGRATION_URL;
if (!database || !/^huahuo_test_/u.test(new URL(database).pathname.slice(1))) throw new Error('ISOLATED_TEST_DB_REQUIRED');
const root = poolFor(loadTestConfig('migrate', { DATABASE_URL: database }));
const calls: { prompt: string; imageUrl: string; mimeType: string }[] = [];
const upstream = createServer(async (req, reply) => {
  if (req.url !== '/internal/v1/image-interpretations' || req.method !== 'POST' || !req.headers['x-huahuo-user-id']) {
    reply.writeHead(400).end(); return;
  }
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  calls.push(JSON.parse(Buffer.concat(chunks).toString()));
  reply.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ text: '图中是日程表' }));
});
let images: ReturnType<typeof createImageInterpretations>;
let storage: StorageService;
let userId: string, otherId: string, sessionId: string;
let originalValues: Record<string, unknown>;
beforeAll(async () => {
  await migrate(loadTestConfig('migrate', { DATABASE_URL: database }));
  originalValues = (await root.query('SELECT "values" FROM runtime_configuration')).rows[0].values;
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening');
  const address = upstream.address(); if (!address || typeof address === 'string') throw new Error('NO_LISTENER');
  const config = mockOssUploadConfig(loadTestConfig('api-server', { ...process.env, ...testJwtEnv,
    APP_ENV: 'test', LOG_LEVEL: 'silent', DATABASE_URL: process.env.TEST_DATABASE_API_URL,
    APP_TOKEN_SECRET: 'image-interpretation-test-'.repeat(3), APP_PUBLIC_BASE_URL: 'https://api.test',
    HUAHUO_AGENT_BASE_URL: `http://127.0.0.1:${address.port}`, REDIS_KEY_PREFIX: 'image-test-' + randomUUID(),
  }));
  storage = new StorageService(poolFor(config), config);
  images = createImageInterpretations(storage);
  userId = await insertFixtureUser(root); otherId = await insertFixtureUser(root); sessionId = randomUUID();
  await insertFixtureSession(root, userId, sessionId);
});
afterAll(async () => {
  await storage?.close(); await storage?.pool.end();
  if (originalValues) await root.query('UPDATE runtime_configuration SET "values"=$1,revision=revision+1', [JSON.stringify(originalValues)]);
  await new Promise<void>(resolve => upstream.close(() => resolve())); await root.end();
});
const interpret = (resourceId: string) => images.interpret({ userId, sessionId, traceId: randomUUID() }, resourceId);
async function resource(owner: string, mime = 'image/png', status = 'ready') {
  const id = randomUUID();
  await root.query(`INSERT INTO resources(resource_id,user_id,file_name,mime_type,size_bytes,object_key,object_version,storage_driver,storage_bucket,status)
    VALUES($1,$2,'image.png',$3,1024,$1,'etag:fixture','aliyun-oss',$4,$5)`, [id, owner, mime, testOssConfig.bucket, status]);
  return id;
}
describe('stateless image interpretation: isolated PostgreSQL/Redis, local Agent, no cloud requests', () => {
  it('uses current runtime prompts and creates no assets, tasks or runs', async () => {
    const id = await resource(userId);
    const counts = async () => (await root.query(`SELECT (SELECT count(*) FROM content_assets WHERE user_id=$1)::int AS assets,
      (SELECT count(*) FROM tasks WHERE user_id=$1)::int AS tasks,(SELECT count(*) FROM ai_template_runs WHERE user_id=$1)::int AS runs`, [userId])).rows[0];
    const before = await counts();
    for (const prompt of ['提取全部文字', '总结图片信息']) {
      await root.query('UPDATE runtime_configuration SET "values"="values"||$1::jsonb,revision=revision+1', [JSON.stringify({ 'imageInterpretation.prompt': prompt })]);
      await expect(interpret(id)).resolves.toEqual({ resourceId: id, text: '图中是日程表' });
      expect(calls.at(-1)).toMatchObject({ prompt, mimeType: 'image/png' });
      expect(new URL(calls.at(-1)!.imageUrl).hostname).toBe('fixture-assets.oss-cn-beijing.aliyuncs.com');
      expect(calls.at(-1)!.imageUrl).toContain(id);
    }
    expect(await counts()).toEqual(before);
  });
  it('rejects foreign, deleting, missing and non-image resources before any model call', async () => {
    const before = calls.length;
    for (const id of [await resource(otherId), await resource(userId, 'image/png', 'deleting'), randomUUID()]) {
      await expect(interpret(id)).rejects.toMatchObject({ statusCode: 404, code: 'RESOURCE_NOT_FOUND' });
    }
    await expect(interpret(await resource(userId, 'application/pdf'))).rejects.toMatchObject({ code: 'IMAGE_INTERPRETATION_FORMAT_UNSUPPORTED' });
    expect(calls).toHaveLength(before);
  });
  it('lets the calling service interpret multiple resources concurrently', async () => {
    const ids = await Promise.all([resource(userId), resource(userId)]);
    const before = calls.length;
    const results = await Promise.all(ids.map(interpret));
    expect(results).toEqual(ids.map(resourceId => ({ resourceId, text: '图中是日程表' })));
    expect(calls.slice(before)).toHaveLength(2);
  });
  it('accepts completed temporary uploads before business persistence and rejects expired sessions', async () => {
    const uploads = storage.uploads;
    const upload = await uploads.admit({ userId, fileName: 'temp.png', mimeType: 'image/png', sizeBytes: 1024,
      storageDriver: 'aliyun-oss', storageBucket: testOssConfig.bucket }, randomUUID());
    await uploads.save({ ...upload, status: 'completed', object: { bytes: 1024, contentType: 'image/png', version: 'etag:fixture', etag: 'fixture', uploadSessionId: upload.id } });
    await expect(interpret(upload.id)).resolves.toMatchObject({ text: '图中是日程表' });
    expect((await root.query('SELECT 1 FROM resources WHERE resource_id=$1', [upload.id])).rowCount).toBe(0);
    const taskScope = { userId, sessionId, traceId: randomUUID() };
    await expect(storage.playbackForTask(taskScope,upload.id)).rejects.toMatchObject({ code: 'RESOURCE_NOT_FOUND' });
    await uploads.forget(upload.id);
    await root.query('UPDATE user_sessions SET revoked_at=now() WHERE id=$1', [sessionId]);
    const before = calls.length;
    const permanent = await resource(userId);
    await expect(interpret(permanent)).rejects.toMatchObject({ code: 'AUTH_SESSION_EXPIRED' });
    await expect(storage.playbackForTask(taskScope,permanent)).resolves.toMatchObject({resourceId:permanent});
    await expect(storage.playbackForTask(taskScope,await resource(otherId))).rejects.toMatchObject({code:'RESOURCE_NOT_FOUND'});
    await root.query("UPDATE users SET status='suspended' WHERE id=$1",[userId]);
    await expect(storage.playbackForTask(taskScope,permanent)).rejects.toMatchObject({code:'RESOURCE_OWNER_UNAVAILABLE'});
    expect(calls).toHaveLength(before);
  });
});
