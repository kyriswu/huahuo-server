import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { buildApiServer } from '../../src/apps/api-server.js';
import { migrate } from '../../src/db/migrate.js';
import { AiTemplateAgentClient } from '../../src/modules/ai-templates/agent-client.js';
import { AssetTemplateImages, type ModelContentPart } from '../../src/modules/ai-templates/asset-images.js';
import { InsightJobs } from '../../src/modules/content-assets/insight-jobs.js';
import { ContentAssetService } from '../../src/modules/content-assets/service.js';
import { AgentOutlineProvider } from '../../src/modules/funasr/outline-provider.js';
import { RecordingOutlineJobs } from '../../src/modules/funasr/recording-outline.js';
import { StorageService } from '../../src/modules/storage/service.js';
import { poolFor } from '../../src/plugins/dependencies.js';
import { loadTestConfig } from '../sms-fixture.js';
import { MockOssStorageAdapter, mockOssUploadConfig } from '../support/oss-upload.js';
import { createTestTaskEngine } from '../support/task-engine.js';
import { fixtureScopeHeaders, insertFixtureSession, insertFixtureUser, testJwtEnv } from './jwt-fixture.js';

const migrationUrl = process.env.TEST_DATABASE_MIGRATION_URL;
if (!migrationUrl || !new URL(migrationUrl).pathname.startsWith('/huahuo_test_')) throw new Error('ISOLATED_TEST_DB_REQUIRED');
const migrator = loadTestConfig('migrate', { DATABASE_URL: migrationUrl });
const apiConfig = mockOssUploadConfig(loadTestConfig('api-server', {
  ...process.env, ...testJwtEnv, DATABASE_URL: process.env.TEST_DATABASE_API_URL,
  APP_TOKEN_SECRET: 'asset-template-images-integration-secret', APP_PUBLIC_BASE_URL: 'https://assets.test',
}));
// Exercise the split endpoint configuration: operational OSS traffic stays
// internal, while the API signs on the public endpoint for the model.
apiConfig.storageAliyunOss!.publicEndpoint = apiConfig.storageAliyunOss!.endpoint;
apiConfig.storageAliyunOss!.endpoint = 'https://oss-cn-beijing-internal.aliyuncs.com';
const workerConfig = { ...apiConfig, role: 'worker' as const, databaseUrl: process.env.TEST_DATABASE_WORKER_URL! };
const root = poolFor(migrator), apiPool = poolFor(apiConfig), worker = poolFor(workerConfig);
const directory = await mkdtemp(join(tmpdir(), 'asset-template-images-'));
const blobs = new MockOssStorageAdapter(directory);
const uploadStorage = new StorageService(apiPool, apiConfig, blobs);
const workerStorage = new StorageService(worker, workerConfig, blobs, uploadStorage.uploads);
const sign = vi.spyOn(blobs, 'signUrl');
const output = '## 纲要\n\n包含图片中的信息。';
const calls: Array<{ userId: string | undefined; path: string | undefined; content?: ModelContentPart[]; text?: string; prompt: string }> = [];
const upstream = createServer(async (request, reply) => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  const input = JSON.parse(Buffer.concat(chunks).toString());
  calls.push({ userId: request.headers['x-huahuo-user-id'] as string, path: request.url, ...input });
  if (request.url !== '/internal/v1/ai-template-runs') {
    reply.writeHead(400).end();
    return;
  }
  reply.writeHead(200, {'content-type':'application/json'}).end(JSON.stringify({ text: output }));
});
let api: Awaited<ReturnType<typeof buildApiServer>>;
let engine: ReturnType<typeof createTestTaskEngine>;
beforeAll(async () => {
  await migrate(migrator);
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const address = upstream.address();
  if (!address || typeof address === 'string') throw new Error('FIXTURE_AGENT_REQUIRED');
  const origin = 'http://127.0.0.1:' + address.port;
  api = await buildApiServer({ config: { ...apiConfig, agentBaseUrl: origin } });
  const assets = new ContentAssetService(worker, '', workerConfig);
  const agent = new AiTemplateAgentClient(origin, fetch, new AssetTemplateImages(workerStorage, true));
  engine = createTestTaskEngine(worker, undefined, {
    outline: new RecordingOutlineJobs(worker, new AgentOutlineProvider(agent), assets),
    insight: new InsightJobs(worker, agent, assets),
  });
}, 20000);
afterAll(async () => {
  await Promise.all([api?.close(), uploadStorage.close(), root.end(), apiPool.end(), worker.end(),
    new Promise<void>(resolve => upstream.close(() => resolve()))]);
  await rm(directory, { recursive: true, force: true });
});

async function account() {
  const userId = await insertFixtureUser(root), sessionId = randomUUID();
  const bearer = await insertFixtureSession(root, userId, sessionId);
  const scope = { userId, sessionId, traceId: randomUUID() };
  return { scope, headers: fixtureScopeHeaders(bearer) };
}

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aYa0AAAAASUVORK5CYII=', 'base64');
async function upload(f: Awaited<ReturnType<typeof account>>, mimeType = 'image/png') {
  const receipt = await uploadStorage.createUpload(f.scope, { sourceKind: 'home_upload',
    fileName: 'test-image', mimeType, sizeBytes: BigInt(png.length) }, randomUUID());
  await blobs.uploadPart(receipt.uploadUrl, png);
  await uploadStorage.complete(f.scope, receipt.uploadId, randomUUID());
  return receipt.resourceId;
}

async function attempt(taskId: string) {
  return await vi.waitFor(async () => {
    const claimed = await engine.claim(taskId, randomUUID());
    expect(claimed).toBeTruthy();
    return claimed!;
  }, { timeout: 2000 });
}

async function create(f: Awaited<ReturnType<typeof account>>, raw: string) {
  const request = { method: 'POST' as const, url: '/api/v1/content-assets',
    headers: { ...f.headers, 'x-idempotency-key': randomUUID() },
    payload: { title: '测量记录', sourceKind: 'home_upload', assetKind: 'creative', parts: { raw } } };
  const created = await api.inject(request);
  expect(created.statusCode, created.body).toBe(200);
  const id = created.json().data.contentAssetId;
  expect((await api.inject(request)).json().data.contentAssetId).toBe(id);
  const path = '/api/v1/content-assets/' + id;
  const outline = async () => (await api.inject({ url: path+'/parts/outline', headers: f.headers })).json().data;
  const detail = async () => (await api.inject({ url: path, headers: f.headers })).json().data;
  const revision = (await detail()).rawPartRevisionId;
  const manual = (key = randomUUID()) => api.inject({
    method: 'POST', url: '/api/v1/ai-template-runs', headers: { ...f.headers, 'x-idempotency-key': key },
    payload: { sceneKey: 'content_asset_outline', itemKey: 'smart_outline', input: { contentAssetId: id, sourceRevision: revision } },
  });
  return { id, path, outline, detail, revision, manual };
}

function normalizedContent(call: typeof calls[number]) {
  expect(call.path).toBe('/internal/v1/ai-template-runs');
  expect(call.text).toBeUndefined();
  return call.content!.map(part => {
    if (part.type === 'text') return part;
    const url = new URL(part.imageUrl);
    expect(url.protocol).toBe('https:');
    expect(url.hostname).toBe('fixture-assets.oss-cn-beijing.aliyuncs.com');
    expect(url.searchParams.has('x-oss-signature')).toBe(true);
    expect(url.searchParams.has('x-oss-process')).toBe(false);
    expect(part.mimeType).toBe('image/png');
    return { type: 'image', resourceId: url.pathname.split('/').at(-1) };
  });
}

it.each(['image-only','mixed'] as const)('uses the same full article for automatic, manual and insight generation (%s)', async mode => {
  const f = await account(), first = await upload(f);
  const second = mode === 'mixed' ? await upload(f) : undefined;
  const raw = second
    ? `调校前\n\n![第一次读数](asset://${first})\n\n调校后\n\n![第二次读数](asset://${second})\n\n再检查原读数\n\n![](asset://${first})`
    : `![](asset://${first})`;
  const asset = await create(f, raw);
  const ownCalls = () => calls.filter(call => call.userId === f.scope.userId);
  const { rows:[task] } = await root.query<{id:string}>("SELECT id FROM tasks WHERE user_id=$1 AND kind='content-asset.initial-outline'",[f.scope.userId]);
  expect(task).toBeTruthy();
  expect(await asset.outline()).toMatchObject({ status: 'processing', taskId: task!.id });
  const signCount = sign.mock.calls.length;
  await engine.execute(await attempt(task!.id));
  expect(await asset.outline()).toMatchObject({ status:'ready', contentMarkdown:output });
  expect(ownCalls()).toHaveLength(1);
  const automatic = normalizedContent(ownCalls()[0]!);
  if (second) {
    expect(automatic).toEqual([
      { type:'text', text:'标题：测量记录\n\n调校前\n\n\n图片说明：第一次读数\n' },
      { type:'image', resourceId:first },
      { type:'text', text:'\n\n调校后\n\n\n图片说明：第二次读数\n' },
      { type:'image', resourceId:second },
      { type:'text', text:'\n\n再检查原读数\n\n' },
      { type:'image', resourceId:first },
    ]);
    expect(ownCalls()[0]!.content![1]).toEqual(ownCalls()[0]!.content![5]);
  } else expect(automatic).toEqual([{ type:'text', text:'标题：测量记录\n\n' }, { type:'image', resourceId:first }]);
  expect(sign.mock.calls.slice(signCount).map(call=>call[0]).sort()).toEqual([first,...(second?[second]:[])].sort());

  const key=randomUUID(), manual=await asset.manual(key);
  expect(manual.statusCode,manual.body).toBe(200);
  expect(manual.json().data.result).toMatchObject({sourceRevision:asset.revision,outlineMarkdown:output});
  expect((await asset.manual(key)).json().data).toEqual(manual.json().data);
  expect(ownCalls()).toHaveLength(2);
  expect(normalizedContent(ownCalls()[1]!)).toEqual(automatic);
  const detail=await asset.detail();
  const selected=await api.inject({method:'PUT',url:asset.path+'/outline-selection',
    headers:{...f.headers,'if-match':detail.etag,'x-idempotency-key':randomUUID()},payload:{runId:manual.json().data.runId}});
  expect(selected.statusCode,selected.body).toBe(200);
  expect((await asset.detail()).outlineSelection.runId).toBe(manual.json().data.runId);

  const added=await api.inject({method:'POST',url:asset.path+'/insight',headers:{...f.headers,'x-idempotency-key':randomUUID()}});
  expect(added.statusCode,added.body).toBe(202);
  await engine.execute(await attempt(added.json().data.taskId));
  expect((await api.inject({url:asset.path+'/parts/germination',headers:f.headers})).json().data).toMatchObject({status:'ready',contentMarkdown:output});
  expect(ownCalls()).toHaveLength(3);
  expect(normalizedContent(ownCalls()[2]!)).toEqual(automatic);
  const persisted=(await root.query("SELECT content_markdown FROM content_asset_parts WHERE content_asset_id=$1 AND part='raw'",[asset.id])).rows[0].content_markdown;
  expect(persisted).toContain(first);
  expect(persisted).not.toContain('https://');
  expect((await root.query("SELECT 1 FROM tasks WHERE user_id=$1 AND kind='content-asset.extract-original'",[f.scope.userId])).rowCount).toBe(0);
  const read = (reader: Awaited<ReturnType<typeof account>>) => api.inject({
    method: 'POST', url: '/internal/v1/content-assets/read', headers: reader.headers,
    payload: { contentAssetId: asset.id },
  });
  const chat = await read(f);
  expect(chat.statusCode, chat.body).toBe(200);
  expect(chat.json().data).not.toHaveProperty('sourceParts');
  expect(chat.json().data.partRevisionId).toBe(asset.revision);
  expect(chat.json().data.modelContent.map((part: ModelContentPart) => part.type === 'text' ? part : {
    type: 'image', resourceId: new URL(part.imageUrl).pathname.split('/').at(-1),
  })).toEqual(automatic);
  for (const part of chat.json().data.modelContent as ModelContentPart[]) {
    if (part.type === 'image') {
      expect(new URL(part.imageUrl).hostname).toBe('fixture-assets.oss-cn-beijing.aliyuncs.com');
      expect(new URL(part.imageUrl).searchParams.has('x-oss-signature')).toBe(true);
      expect(part.mimeType).toBe('image/png');
    }
  }
  expect((await read(await account())).statusCode).toBe(404);
}, 15000);

it('reports an unsupported original before contacting the model in either outline entry point', async () => {
  const f=await account(), id=await upload(f,'image/heic'), asset=await create(f,`![](asset://${id})`);
  const taskId=(await asset.outline()).taskId;
  const claimed=await attempt(taskId);
  await expect(engine.execute(claimed)).rejects.toMatchObject({code:'AI_TEMPLATE_IMAGE_FORMAT_UNSUPPORTED'});
  await engine.fail(claimed,'AI_TEMPLATE_IMAGE_FORMAT_UNSUPPORTED',false);
  expect(await asset.outline()).toMatchObject({status:'failed',error:{
    code:'AI_TEMPLATE_IMAGE_FORMAT_UNSUPPORTED',message:'正文包含暂不支持的图片格式。',retryable:false,
  }});
  const manual=await asset.manual();
  expect(manual.statusCode,manual.body).toBe(400);
  expect(manual.json().error).toMatchObject({code:'AI_TEMPLATE_IMAGE_FORMAT_UNSUPPORTED',message:'正文包含暂不支持的图片格式。'});
  expect(calls.filter(call=>call.userId===f.scope.userId)).toHaveLength(0);
  expect((await asset.detail()).rawPartRevisionId).toBe(asset.revision);
});

it('retries a failed public image preparation without duplicating a model call', async () => {
  const f=await account(), id=await upload(f), asset=await create(f,`![](asset://${id})`);
  const taskId=(await asset.outline()).taskId;
  const claimed=await attempt(taskId);
  sign.mockResolvedValueOnce('https://fixture-assets.oss-cn-beijing-internal.aliyuncs.com/'+id);
  const code='AI_TEMPLATE_IMAGE_PUBLIC_URL_UNAVAILABLE';
  await expect(engine.execute(claimed)).rejects.toMatchObject({code,retryable:true});
  await root.query('UPDATE tasks SET max_attempts=attempt_no WHERE id=$1',[taskId]);
  await engine.fail(claimed,code,true);
  expect(await asset.outline()).toMatchObject({status:'failed',error:{code,retryable:true}});
  const ownCalls=()=>calls.filter(call=>call.userId===f.scope.userId);
  expect(ownCalls()).toHaveLength(0);
  const retried=await api.inject({method:'POST',url:'/api/v1/tasks/'+taskId+'/retry',
    headers:{...f.headers,'x-idempotency-key':randomUUID()},payload:{stage:'runtime'}});
  expect(retried.statusCode,retried.body).toBe(200);
  await engine.execute(await attempt(taskId));
  expect(await asset.outline()).toMatchObject({status:'ready',contentMarkdown:output});
  expect(ownCalls()).toHaveLength(1);
  expect(normalizedContent(ownCalls()[0]!)).toEqual([
    {type:'text',text:'标题：测量记录\n\n'},{type:'image',resourceId:id},
  ]);
});
