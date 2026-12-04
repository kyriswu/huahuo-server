import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { buildApiServer } from '../../src/apps/api-server.js';
import { migrate } from '../../src/db/migrate.js';
import { AiTemplateRuns } from '../../src/modules/ai-templates/runs.js';
import { InsightJobs } from '../../src/modules/content-assets/insight-jobs.js';
import { ContentAssetService } from '../../src/modules/content-assets/service.js';
import { ServiceRecordingOutlineProvider } from '../../src/modules/funasr/outline-provider.js';
import { persistAudioTranscript } from '../../src/modules/funasr/transcript-data.js';
import { FunAsrTranscripts } from '../../src/modules/funasr/transcript.js';
import { transaction } from '../../src/modules/identity/store.js';
import { TaskEngine } from '../../src/modules/tasks/engine.js';
import { TaskScheduler } from '../../src/modules/tasks/scheduler.js';
import { poolFor } from '../../src/plugins/dependencies.js';
import { loadTestConfig } from '../sms-fixture.js';
import { fixtureScopeHeaders, insertFixtureSession, insertFixtureUser, testJwtEnv } from './jwt-fixture.js';

function isolated(url?: string) {
  if (!url || !new URL(url).pathname.startsWith('/huahuo_test_')) throw new Error('ISOLATED_TEST_DB_REQUIRED');
  return url;
}

const migrator = loadTestConfig('migrate', { ...process.env, DATABASE_URL: isolated(process.env.TEST_DATABASE_MIGRATION_URL) });
const config = loadTestConfig('api-server', {
  ...process.env, ...testJwtEnv, APP_TOKEN_SECRET: 'asset-insight-integration-secret-123',
  APP_PUBLIC_BASE_URL: 'https://asset.test', DATABASE_URL: isolated(process.env.TEST_DATABASE_API_URL),
});
const root = poolFor(migrator), api = poolFor(config);
const worker = poolFor(loadTestConfig('worker', { ...process.env, DATABASE_URL: isolated(process.env.TEST_DATABASE_WORKER_URL) }));
const assets = new ContentAssetService(api, config.appTokenSecret!, config);
const markdown = '## 观点\n材料中的变化值得展开。';
const calls: { key: string; prompt: string; text: string; stream: boolean }[] = [];
const loseResponse = new Set<string>();
const injectImage = new Set<string>();
const agent = createServer(async (request, reply) => {
  const key = request.headers['x-idempotency-key'];
  if (request.method !== 'POST' || request.url !== '/generate' || typeof key !== 'string'
    || request.headers.authorization !== 'Bearer fixture-service') {
    reply.writeHead(401).end();
    return;
  }
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk);
  calls.push({ ...JSON.parse(Buffer.concat(chunks).toString()), key });
  if (loseResponse.delete(key)) reply.writeHead(504).end();
  else {
    const text = injectImage.delete(key) ? '![图](https://example.test/image)' : markdown;
    reply.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ text }));
  }
});

let server: Awaited<ReturnType<typeof buildApiServer>>;
let engine: TaskEngine;
let jobs: InsightJobs;
beforeAll(async () => {
  await migrate(migrator);
  agent.listen(0, '127.0.0.1');
  await once(agent, 'listening');
  const address = agent.address();
  if (!address || typeof address === 'string') throw new Error('FIXTURE_AGENT_REQUIRED');
  const provider = new ServiceRecordingOutlineProvider({ url: `http://127.0.0.1:${address.port}/generate`, token: 'fixture-service' });
  jobs = new InsightJobs(worker, provider, new ContentAssetService(worker, '', { ...config, tagExtractorProvider: 'deterministic' }));
  engine = new TaskEngine(worker, 15_000, undefined, undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, undefined, undefined, jobs);
  server = await buildApiServer({ config });
}, 20_000);
afterAll(async () => {
  await Promise.all([server?.close(), root.end(), api.end(), worker.end(),
    new Promise<void>(resolve => agent.close(() => resolve()))]);
});

async function fixture(raw = '当前材料', germination = '', audio = false) {
  const scope = { userId: await insertFixtureUser(root), sessionId: randomUUID(), traceId: randomUUID() };
  const headers = fixtureScopeHeaders(await insertFixtureSession(root, scope.userId, scope.sessionId));
  const asset = await assets.createContentAsset(scope, {
    title: '材料', parts: { raw, germination }, ...(audio ? { assetKind: 'audio' as const } : {}),
  }, randomUUID());
  const id = asset.contentAssetId, path = `/api/v1/content-assets/${id}`;
  const get = (url = path) => server.inject({ url, headers });
  const post = (url = path + '/insight', key: string = randomUUID(), payload?: object) =>
    server.inject({ method: 'POST', url, headers: { ...headers, 'x-idempotency-key': key }, payload });
  const start = async () => {
    const res = await post();
    expect(res.statusCode, res.body).toBe(202);
    expect(res.json().data).toMatchObject({ insightStatus: 'processing', taskId: expect.any(String) });
    return res.json().data.taskId as string;
  };
  return { scope, headers, asset, id, path, get, post, start };
}

async function claim(taskId: string) {
  const attempt = await engine.claim(taskId, randomUUID());
  if (!attempt) throw new Error('INSIGHT_TASK_NOT_CLAIMABLE');
  return attempt;
}

it('deduplicates concurrent requests, publishes once and preserves the selected outline and tags', async () => {
  const f = await fixture();
  const runs = new AiTemplateRuns(api);
  const { run } = await runs.begin(f.scope, randomUUID(), {
    sceneKey: 'content_asset_outline', itemKey: 'smart_outline',
    input: { contentAssetId: f.id, sourceRevision: f.asset.parts.raw!.partRevisionId },
  }, true);
  await runs.complete(f.scope, run, '原有纲要', new AbortController().signal);
  await assets.selectOutline(f.scope, f.id, run.id, f.asset.etag, randomUUID());
  const tags = await assets.replaceContentAssetTags(f.scope, f.id, ['材料'], `"tags-${f.id}-0"`, randomUUID());
  const before = (await f.get()).json().data;
  expect(before.insightStatus).toBe('idle');
  const key = randomUUID();
  const responses = await Promise.all([f.post(undefined, key), f.post(undefined, key), f.post(undefined, randomUUID(), {})]);
  const taskId = responses[0].json().data.taskId as string;
  for (const response of responses) {
    expect(response.statusCode, response.body).toBe(202);
    expect(response.json().data).toMatchObject({ taskId, insightStatus: 'processing' });
  }
  expect((await f.get()).json().data).toMatchObject({ insightStatus: 'processing', insightTaskId: taskId });
  const taskCount = async () => (await root.query('SELECT id FROM tasks WHERE user_id=$1', [f.scope.userId])).rowCount;
  const count = await taskCount();
  expect(await engine.execute(await claim(taskId))).toBe(true);
  expect(await engine.claim(taskId, randomUUID())).toBeNull();
  expect(await taskCount()).toBe(count);
  expect(calls.filter(c => c.key === taskId)).toEqual([{ key: taskId, prompt: expect.any(String), text: '当前材料', stream: false }]);
  const after = (await f.get()).json().data;
  expect(after).toMatchObject({ insightStatus: 'succeeded', outlineSelection: before.outlineSelection });
  expect(after.etag).not.toBe(before.etag);
  expect(after.parts).toEqual([before.parts[0], before.parts[1], expect.objectContaining({ part: 'germination', contentMarkdown: markdown })]);
  expect(after.parts[2].partRevisionId).not.toBe(before.parts[2].partRevisionId);
  expect(await assets.contentAssetTags(f.scope, f.id)).toMatchObject({ tags: tags.tags, tagEtag: tags.tagEtag });
  expect((await root.query('SELECT state,result_text FROM ai_template_runs WHERE id=$1 AND scene_key=$2',
    [taskId, 'content_asset_insight'])).rows).toEqual([{ state: 'succeeded', result_text: markdown }]);
  expect((await root.query('SELECT 1 FROM content_events WHERE object_id=$1 AND revision_id=$2',
    [f.id, after.contentAssetRevisionId])).rowCount).toBe(1);
  const hidden = await f.get('/api/v1/ai-template-runs/' + taskId);
  expect(hidden.statusCode).toBe(404);
  expect(hidden.json().error.code).toBe('AI_TEMPLATE_RUN_NOT_FOUND');

  await assets.updateContentAsset(f.scope, f.id, { parts: { raw: '修改后的原文', germination: '' } }, after.etag, randomUUID());
  const again = await f.post();
  expect(again.statusCode).toBe(200);
  expect(again.json().data.insightStatus).toBe('succeeded');
  expect((await f.get()).json().data.parts[2].contentMarkdown).toBe('');
  expect(await taskCount()).toBe(count);
});

it.each(['queued', 'running'])('preserves an existing %s tag task when only insight changes', async state => {
  const f = await fixture();
  const tagged = new ContentAssetService(api, config.appTokenSecret!, { ...config, tagExtractorProvider: 'deterministic' });
  const tag = await tagged.requestTagExtraction(f.scope, f.id, randomUUID());
  const insightId = await f.start();
  const completeInsight = async () => expect(await engine.execute(await claim(insightId))).toBe(true);
  if (state === 'queued') await completeInsight();
  const tags = new TaskEngine(worker, 15_000, undefined, undefined, {
    provider: 'fixture',
    async extract() {
      if (state === 'running') await completeInsight();
      return { provider: 'fixture', labels: ['材料'] };
    },
  });
  expect(await tags.execute(await claim(tag.taskId))).toBe(true);
  expect(await assets.contentAssetTags(f.scope, f.id)).toMatchObject({
    extraction: { taskId: tag.taskId, outcome: 'applied' }, tags: [{ displayName: '材料' }],
  });
});

it('checks account ownership, idempotency and source readiness without exposing a generic template entry point', async () => {
  const f = await fixture(), other = await fixture('', '手写洞察');
  expect((await other.post()).json().data.insightStatus).toBe('succeeded');
  expect((await other.post(f.path + '/insight')).statusCode).toBe(404);
  expect((await server.inject({ method: 'POST', url: f.path + '/insight', headers: f.headers })).statusCode).toBe(400);
  for (const raw of ['', 'https://example.test/page', '文'.repeat(50_001)]) {
    const empty = await fixture(raw);
    const invalid = await empty.post();
    expect(invalid.statusCode).toBe(422);
    expect(invalid.json().error.code).toBe('INSIGHT_SOURCE_INVALID');
  }
  expect((await f.post(undefined, randomUUID(), { text: '客户端替换原文' })).statusCode).toBe(400);
  expect((await f.post('/api/v1/ai-template-runs', randomUUID(), {
    sceneKey: 'content_asset_insight', itemKey: 'deep_insight',
    input: { contentAssetId: f.id, sourceRevision: f.asset.parts.raw!.partRevisionId },
  })).statusCode).toBe(400);
  const taskId = await f.start();
  expect((await other.get('/api/v1/tasks/' + taskId)).statusCode).toBe(404);
  expect((await other.post('/api/v1/tasks/' + taskId + '/retry', randomUUID(), {})).statusCode).toBe(404);
});

it('rejects model-generated image references before any body or success receipt is saved', async () => {
  const f = await fixture(), taskId = await f.start();
  injectImage.add(taskId);
  const attempt = await claim(taskId);
  await expect(engine.execute(attempt)).rejects.toMatchObject({ code: 'AI_TEMPLATE_AGENT_RESPONSE_INVALID' });
  await engine.fail(attempt, 'AI_TEMPLATE_AGENT_RESPONSE_INVALID', false);
  expect((await f.get()).json().data).toMatchObject({ insightStatus: 'failed', etag: f.asset.etag });
  expect((await assets.getContentAsset(f.scope, f.id)).parts.germination!.contentMarkdown).toBe('');
  const next = await f.start();
  expect(next).not.toBe(taskId);
  expect(await engine.execute(await claim(next))).toBe(true);
});

it('creates a genuinely absent germination part and retries an uncertain response only on explicit request', async () => {
  const f = await fixture();
  await root.query("DELETE FROM content_asset_parts WHERE content_asset_id=$1 AND part='germination'", [f.id]);
  const taskId = await f.start(), taskPath = '/api/v1/tasks/' + taskId;
  loseResponse.add(taskId);
  const attempt = await claim(taskId);
  await expect(engine.execute(attempt)).rejects.toMatchObject({ code: 'INSIGHT_OUTCOME_UNKNOWN', retryable: true });
  await engine.fail(attempt, 'INSIGHT_OUTCOME_UNKNOWN', true);
  expect((await f.get(taskPath)).json().data.task.state).toBe('failed');
  expect((await f.get()).json().data).toMatchObject({ insightStatus: 'failed', insightTaskId: taskId });
  expect((await f.post()).json().data).toMatchObject({ insightStatus: 'failed', taskId });
  const retry = await f.post(taskPath + '/retry', randomUUID(), {});
  expect(retry.statusCode, retry.body).toBe(200);
  expect(await engine.execute(await claim(taskId))).toBe(true);
  const received = calls.filter(c => c.key === taskId);
  expect(received).toHaveLength(2);
  expect(received[1]).toEqual(received[0]);
  expect((await f.get()).json().data.parts[2].contentMarkdown).toBe(markdown);
});

it('fences a worker whose lease expired after sending and recovers without a second remote dispatch', async () => {
  const f = await fixture();
  const taskId = await f.start(), taskPath = '/api/v1/tasks/' + taskId;
  const attempt = await claim(taskId);
  const result = await jobs.execute(attempt);
  expect((await f.post(taskPath + '/cancel', randomUUID(), {})).statusCode).toBe(409);
  await root.query("UPDATE tasks SET lease_until=now()-interval '1 second' WHERE id=$1", [taskId]);
  expect(await engine.finish(attempt, result.digest, result.bytes, result.apply)).toBe(false);
  const scheduler = poolFor(loadTestConfig('scheduler', { ...process.env, DATABASE_URL: isolated(process.env.TEST_DATABASE_SCHEDULER_URL) }));
  try { await new TaskScheduler(scheduler, { publish: async () => {} }).recover(); }
  finally { await scheduler.end(); }
  expect((await f.get(taskPath)).json().data.task).toMatchObject({
    state: 'failed', error: { code: 'INSIGHT_OUTCOME_UNKNOWN', retryable: true },
  });
  expect(await engine.claim(taskId, randomUUID())).toBeNull();
  expect(calls.filter(c => c.key === taskId)).toHaveLength(1);
  expect((await f.get()).json().data.parts[2].contentMarkdown).toBe('');
});

it.each(['raw', 'germination'] as const)('does not overwrite a concurrent %s edit or commit a success record', async part => {
  const f = await fixture();
  const attempt = await claim(await f.start());
  const result = await jobs.execute(attempt);
  const edited = await assets.putContentAssetPart(f.scope, f.id, part, '用户的新内容', f.asset.etag, randomUUID());
  const code = part === 'raw' ? 'AI_TEMPLATE_SOURCE_CHANGED' : 'INSIGHT_TARGET_CHANGED';
  await expect(engine.finish(attempt, result.digest, result.bytes, result.apply)).rejects.toMatchObject({ code });
  await engine.fail(attempt, code, false);
  expect((await assets.getContentAsset(f.scope, f.id)).etag).toBe(edited.etag);
  expect((await root.query('SELECT state FROM ai_template_runs WHERE id=$1', [attempt.task.id])).rows[0].state).toBe('failed');
  if (part === 'raw') {
    const next = await f.start();
    expect(next).not.toBe(attempt.task.id);
    await engine.execute(await claim(next));
    expect(calls.find(c => c.key === next)?.text).toBe('用户的新内容');
  } else {
    expect((await f.post()).json().data.insightStatus).toBe('succeeded');
    expect((await f.get()).json().data.parts[2].contentMarkdown).toBe('用户的新内容');
  }
});

it('uses corrected audio text and fences another segment edit even when raw has not changed', async () => {
  const f = await fixture('原始转写', '', true);
  const resourceId = randomUUID(), transcriptionId = randomUUID();
  await transaction(root, async tx => {
    await tx.query(`INSERT INTO resources(resource_id,user_id,file_name,mime_type,size_bytes,object_key,object_version,storage_driver,status)
      VALUES($1,$2,'card.m4a','audio/mp4',10,$3,'1','local','ready')`, [resourceId, f.scope.userId, randomUUID()]);
    await tx.query("INSERT INTO content_asset_resource_refs(content_asset_id,resource_id,usage,ref_order) VALUES($1,$2,'original',0)", [f.id, resourceId]);
    await persistAudioTranscript(tx, { assetId: f.id, resourceId, transcriptionId, transcript: {
      text: '原始转写', durationSeconds: 1, segments: [{ startMs: 0, endMs: 1000, speakerId: null, text: '原始转写' }],
    } });
  });
  const transcripts = new FunAsrTranscripts(api, config.appTokenSecret!);
  const edit = (text: string, revision: number) =>
    transcripts.edit(f.scope, f.id, transcriptionId + ':0', { text, revision }, randomUUID());
  await edit('第一次校对', 0);
  const attempt = await claim(await f.start());
  const result = await jobs.execute(attempt);
  expect(calls.find(c => c.key === attempt.task.id)?.text).toBe('第一次校对');
  await edit('第二次校对', 1);
  await expect(engine.finish(attempt, result.digest, result.bytes, result.apply))
    .rejects.toMatchObject({ code: 'AI_TEMPLATE_SOURCE_CHANGED' });
  await engine.fail(attempt, 'AI_TEMPLATE_SOURCE_CHANGED', false);
  const next = await f.start();
  expect(await engine.execute(await claim(next))).toBe(true);
  expect(calls.find(c => c.key === next)?.text).toBe('第二次校对');
  expect((await assets.getContentAsset(f.scope, f.id)).parts.raw).toEqual(f.asset.parts.raw);
});
