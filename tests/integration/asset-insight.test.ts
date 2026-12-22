import pg from 'pg';
import { createTestTaskEngine } from '../support/task-engine.js';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { buildApiServer } from '../../src/apps/api-server.js';
import { migrate } from '../../src/db/migrate.js';
import { AiTemplateAgentClient } from '../../src/modules/ai-templates/agent-client.js';
import { InsightJobs } from '../../src/modules/content-assets/insight-jobs.js';
import { AiTemplateRuns } from '../../src/modules/ai-templates/runs.js';
import { ContentAssetService } from '../../src/modules/content-assets/service.js';
import { persistAudioTranscript } from '../../src/modules/funasr/transcript-data.js';
import { FunAsrTranscripts } from '../../src/modules/funasr/transcript.js';
import { transaction } from '../../src/modules/identity/store.js';
import { createTaskScheduler } from '../../src/apps/task-workflows.js';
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
const calls: { key: string; userId: string; sessionId: string; method: string; prompt: string; text: string; stream: boolean }[] = [];
const failOnce = new Map<string, number>();
const injectImage = new Set<string>();
let gate: Promise<void> | undefined;
let release: (() => void) | undefined;
function holdAgent() {
  gate = new Promise<void>(resolve => { release = resolve; });
  return () => release?.();
}
const activeAttempts = new Map<string, Promise<void>>();
afterEach(async () => {
  release?.(); gate = undefined; release = undefined;
  await Promise.allSettled(activeAttempts.values());
});
const agent = createServer(async (request, reply) => {
  const key = request.headers['x-idempotency-key'];
  const userId = request.headers['x-huahuo-user-id'], sessionId = request.headers['x-huahuo-session-id'];
  const method = request.headers['x-huahuo-auth-method'];
  if (request.method !== 'POST' || request.url !== '/internal/v1/ai-template-runs' || typeof key !== 'string'
    || typeof userId !== 'string' || typeof sessionId !== 'string' || !request.headers['x-trace-id']
    || (method !== 'bearer' && method !== 'cookie') || request.headers.authorization || request.headers.cookie) {
    reply.writeHead(401).end();
    return;
  }
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk);
  calls.push({ ...JSON.parse(Buffer.concat(chunks).toString()), key, userId, sessionId, method });
  await gate;
  const failure = failOnce.get(userId);
  if (failure) {
    failOnce.delete(userId);
    reply.writeHead(failure).end();
  } else {
    const text = injectImage.delete(userId) ? '![图](https://example.test/image)' : markdown;
    reply.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ text }));
  }
});

let server: Awaited<ReturnType<typeof buildApiServer>>;
let engine: ReturnType<typeof createTestTaskEngine>;
beforeAll(async () => {
  await migrate(migrator);
  agent.listen(0, '127.0.0.1');
  await once(agent, 'listening');
  const address = agent.address();
  if (!address || typeof address === 'string') throw new Error('FIXTURE_AGENT_REQUIRED');
  const origin=`http://127.0.0.1:${address.port}`;
  server = await buildApiServer({ config: { ...config, agentBaseUrl:origin } });
  engine=createTestTaskEngine(worker,undefined,{insight:new InsightJobs(worker,new AiTemplateAgentClient(origin),new ContentAssetService(worker,'',config))});
}, 20_000);
afterAll(async () => {
  await Promise.all([server?.close(), root.end(), api.end(), worker.end(),
    new Promise<void>(resolve => agent.close(() => resolve()))]);
});

async function fixture(raw = '当前材料', germination = '', audio = false) {
  const scope = { userId: await insertFixtureUser(root), sessionId: randomUUID(), traceId: randomUUID() };
  const headers = fixtureScopeHeaders(await insertFixtureSession(root, scope.userId, scope.sessionId));
  const asset = await assets.createContentAsset(scope, {
    sourceKind: 'home_upload', title: '材料', parts: { raw, germination }, ...(audio ? { assetKind: 'audio' as const } : {}),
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
  const insight = async () => {
    const response = await get(path + '/parts/germination');
    expect(response.statusCode, response.body).toBe(200);
    return response.json().data;
  };
  return { scope, headers, asset, id, path, get, post, start, insight };
}

async function deliver(id:string) {
  if(activeAttempts.has(id))return;
  const attempt=await engine.claim(id,randomUUID());
  if(!attempt)return;
  const work=(async()=>{
    try { await engine.execute(attempt); }
    catch(error) {
      const failure=error as {code?:string;retryable?:boolean};
      await engine.fail(attempt,failure.code??'INSIGHT_EXECUTION_FAILED',failure.retryable!==false);
    }
  })();
  activeAttempts.set(id,work);
  void work.finally(()=>activeAttempts.delete(id));
}

const received = async (id: string) => {
  await deliver(id);
  await vi.waitFor(() => {
    expect(calls.some(call => call.key === id)).toBe(true);
  }, { interval: 20, timeout: 3000 });
};

async function settled(headers: Record<string, string>, id: string, errorCode?: string) {
  await deliver(id);
  const task = await vi.waitFor(async () => {
    const res = await server.inject({ url: '/api/v1/tasks/' + id, headers });
    expect(res.statusCode, res.body).toBe(200);
    const current = res.json().data.task;
    expect(['succeeded', 'failed']).toContain(current.state);
    return current;
  }, { interval: 20, timeout: 3000 });
  expect(task).toMatchObject(errorCode ? { state: 'failed', error: { code: errorCode } } : { state: 'succeeded' });
  return task;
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
  expect(before).not.toHaveProperty('insightStatus');
  expect(before).not.toHaveProperty('insightTaskId');
  const initial = await f.insight();
  expect(initial).toMatchObject({ status: 'idle', title: '深度洞察', taskId: null, error: null });
  const key = randomUUID();
  const resume = holdAgent();
  const responses = await Promise.all([f.post(undefined, key), f.post(undefined, key), f.post(undefined, randomUUID(), {})]);
  const taskId = responses[0].json().data.taskId as string;
  for (const response of responses) {
    expect(response.statusCode, response.body).toBe(202);
    expect(response.json().data).toMatchObject({ taskId, insightStatus: 'processing' });
  }
  expect(await f.insight()).toMatchObject({ status: 'processing', taskId, contentMarkdown: '', error: null });
  const taskCount = async () => (await root.query('SELECT id FROM tasks WHERE user_id=$1', [f.scope.userId])).rowCount;
  const count = await taskCount();
  expect(calls.filter(call=>call.key===taskId)).toHaveLength(0);
  expect((await root.query("SELECT 1 FROM task_outbox WHERE task_id=$1 AND status='pending'", [taskId])).rowCount).toBe(1);
  await received(taskId);
  expect(await engine.claim(taskId, randomUUID())).toBeNull();
  expect((await root.query("SELECT 1 FROM task_outbox WHERE task_id=$1 AND status='pending'", [taskId])).rowCount).toBe(0);
  expect((await root.query('SELECT body FROM task_inputs WHERE id=$1', [taskId])).rows[0].body).not.toContain(f.scope.sessionId);
  resume();
  const done = await settled(f.headers, taskId);
  const result = await f.get('/api/v1/tasks/' + taskId + '/result');
  expect(result.statusCode, result.body).toBe(200);
  expect(result.json().data).toMatchObject({ taskId, resultId: done.resultId, byteCount: Buffer.byteLength(markdown) });
  expect(await engine.claim(taskId, randomUUID())).toBeNull();
  expect(await taskCount()).toBe(count);
  expect(calls.filter(c => c.key === taskId)).toEqual([{
    key: taskId, userId: f.scope.userId, sessionId: taskId, method: 'bearer', prompt: expect.any(String), text: '标题：材料\n\n当前材料', stream: false,
  }]);
  const after = (await f.get()).json().data;
  expect(after).toMatchObject({ outlineSelection: before.outlineSelection, parts: before.parts });
  expect(after.etag).not.toBe(before.etag);
  const generated = await f.insight();
  expect(generated).toMatchObject({ part: 'germination', status: 'ready', taskId, contentMarkdown: markdown, etag: after.etag });
  expect(generated.partRevisionId).not.toBe(initial.partRevisionId);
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
  expect(await f.insight()).toMatchObject({status:'ready',contentMarkdown:''});
  expect(await taskCount()).toBe(count);
});

it('checks account ownership, idempotency and source readiness without exposing a generic template entry point', async () => {
  const f = await fixture(), other = await fixture('', '手写洞察');
  expect((await other.post()).json().data.insightStatus).toBe('succeeded');
  for (const part of ['outline','germination']) {
    expect((await other.get(f.path + '/parts/' + part)).statusCode).toBe(404);
  }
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
  await settled(f.headers, taskId);
  expect((await other.get('/api/v1/tasks/' + taskId)).statusCode).toBe(404);
  expect((await other.get('/api/v1/tasks/' + taskId + '/result')).statusCode).toBe(404);
  expect((await other.post('/api/v1/tasks/' + taskId + '/retry', randomUUID(), {})).statusCode).toBe(404);
});

it('rejects model-generated image references before any body or success receipt is saved', async () => {
  const f = await fixture();
  injectImage.add(f.scope.userId);
  const taskId = await f.start();
  await settled(f.headers, taskId, 'AI_TEMPLATE_AGENT_RESPONSE_INVALID');
  expect(await f.insight()).toMatchObject({ status: 'failed', etag: f.asset.etag, error: { code: 'AI_TEMPLATE_AGENT_RESPONSE_INVALID' } });
  expect((await assets.getContentAsset(f.scope, f.id)).parts.germination!.contentMarkdown).toBe('');
  const next = await f.start();
  expect(next).not.toBe(taskId);
  await settled(f.headers, next);
});

it('creates a genuinely absent germination part and retries a rejected call only on explicit request', async () => {
  const f = await fixture();
  await root.query("DELETE FROM content_asset_parts WHERE content_asset_id=$1 AND part='germination'", [f.id]);
  failOnce.set(f.scope.userId, 429);
  const taskId = await f.start(), taskPath = '/api/v1/tasks/' + taskId;
  await settled(f.headers, taskId, 'INSIGHT_PROVIDER_REJECTED');
  expect((await f.get(taskPath)).json().data).toMatchObject({ task: { state: 'failed' }, retryActions: [{ allowed: true }] });
  expect(await engine.claim(taskId, randomUUID())).toBeNull();
  expect(await f.insight()).toMatchObject({ status: 'failed', taskId, error: {code:'INSIGHT_PROVIDER_REJECTED',retryable:true} });
  expect((await f.post()).json().data).toMatchObject({ insightStatus: 'failed', taskId });
  const key = randomUUID();
  const retries = await Promise.all([f.post(taskPath + '/retry', key, {}), f.post(taskPath + '/retry', key, {})]);
  for (const retry of retries) expect(retry.statusCode, retry.body).toBe(200);
  await settled(f.headers, taskId);
  const received = calls.filter(c => c.key === taskId);
  expect(received).toHaveLength(2);
  expect(received[1]).toEqual(received[0]);
  expect((await f.insight()).contentMarkdown).toBe(markdown);
});

async function elapseUnknownInsightWait(taskId: string) {
  await transaction(root, async tx => {
    await tx.query("UPDATE ai_template_runs SET finished_at=now()-interval '3 minutes' WHERE id=$1", [taskId]);
    await tx.query("UPDATE tasks SET available_at=now()-interval '3 minutes' WHERE id=$1", [taskId]);
  });
}

it('lets only the owner explicitly retry an unknown outcome after the wait', async () => {
  const f = await fixture(), other = await fixture();
  failOnce.set(f.scope.userId, 504);
  const taskId = await f.start(), taskPath = '/api/v1/tasks/' + taskId;
  await settled(f.headers, taskId, 'INSIGHT_OUTCOME_UNKNOWN');
  expect((await f.get(taskPath)).json().data.task).toMatchObject({
    state: 'failed', error: { code: 'INSIGHT_OUTCOME_UNKNOWN', retryable: false },
  });
  expect((await f.post(taskPath + '/retry', randomUUID(), {})).statusCode).toBe(409);
  expect((await f.get(taskPath)).json().data.retryActions).toMatchObject([{ allowed: false }]);
  await elapseUnknownInsightWait(taskId);
  expect((await f.get(taskPath)).json().data).toMatchObject({
    task: { error: { code: 'INSIGHT_OUTCOME_UNKNOWN', retryable: true } },
    retryActions: [{ action: 'runtime', allowed: true }],
  });
  expect((await f.post()).json().data).toMatchObject({ insightStatus: 'failed', taskId });
  expect((await other.post(taskPath + '/retry', randomUUID(), {})).statusCode).toBe(404);
  expect(await engine.claim(taskId, randomUUID())).toBeNull();
  expect(calls.filter(c => c.key === taskId)).toHaveLength(1);
  expect((await f.insight()).contentMarkdown).toBe('');
  const resumed = holdAgent();
  const retries = await Promise.all([f.post(taskPath + '/retry', randomUUID(), {}), f.post(taskPath + '/retry', randomUUID(), {})]);
  expect(retries.map(r => r.statusCode).sort()).toEqual([200, 409]);
  expect((await f.get(taskPath)).json().data.retryActions).toMatchObject([{ allowed: false }]);
  resumed();
  await settled(f.headers, taskId);
  const dispatched = calls.filter(c => c.key === taskId);
  expect(dispatched).toHaveLength(2);
  expect(dispatched[1]).toEqual(dispatched[0]);
  expect((await f.insight()).contentMarkdown).toBe(markdown);
  expect((await f.post()).json().data).toMatchObject({ insightStatus: 'succeeded', taskId });
  const alreadyDone = await f.post(taskPath + '/retry', randomUUID(), {});
  expect(alreadyDone.statusCode).toBe(200);
  expect(alreadyDone.json().data.task).toMatchObject({ taskId, state: 'succeeded', resultId: expect.any(String) });
  expect(calls.filter(c => c.key === taskId)).toHaveLength(2);
});

it.each(['raw', 'germination'] as const)('does not retry an unknown outcome after the user changed %s', async part => {
  const f = await fixture();
  failOnce.set(f.scope.userId, 504);
  const taskId = await f.start(), taskPath = '/api/v1/tasks/' + taskId;
  await settled(f.headers, taskId, 'INSIGHT_OUTCOME_UNKNOWN');
  await elapseUnknownInsightWait(taskId);
  await assets.updateContentAsset(f.scope, f.id, {parts:{[part]:'用户的新内容'}}, f.asset.etag, randomUUID());
  const retry = await f.post(taskPath + '/retry', randomUUID(), {});
  expect(retry.statusCode).toBe(409);
  expect(retry.json().error.code).toBe(part === 'raw' ? 'AI_TEMPLATE_SOURCE_CHANGED' : 'TASK_RETRY_NOT_ALLOWED');
  expect((await f.post()).json().data.insightStatus).toBe(part === 'raw' ? 'failed' : 'succeeded');
  expect(calls.filter(c => c.key === taskId)).toHaveLength(1);
});

it('shows an accepted insight to a web session while processing and after the phone logs out', async () => {
  const f = await fixture(), resume = holdAgent();
  const id = await f.start();
  await received(id);
  await root.query('UPDATE user_sessions SET revoked_at=now() WHERE id=$1', [f.scope.sessionId]);
  const browser = randomUUID();
  const web = { ...fixtureScopeHeaders(await insertFixtureSession(root, f.scope.userId, browser, 'web')),
    'x-huahuo-auth-method': 'cookie' };
  await root.query("UPDATE user_sessions SET client_type='web' WHERE id=$1",[browser]);
  const read = () => server.inject({url:f.path + '/parts/germination',headers:web});
  try {
    expect((await f.get()).statusCode).toBe(401);
    expect((await read()).json().data).toMatchObject({status:'processing',taskId:id});
  } finally { resume(); }
  await settled(web,id);
  expect((await read()).json().data).toMatchObject({status:'ready',contentMarkdown:markdown});
  expect(calls.filter(call => call.key === id)).toHaveLength(1);
});

it.each(['queued','interrupted before dispatch'])('finishes an insight once after logout (%s)', async mode => {
  const f = await fixture();
  const id = await f.start();
  expect((await root.query('SELECT state FROM tasks WHERE id=$1',[id])).rows[0].state).toBe('queued');
  await root.query('UPDATE user_sessions SET revoked_at=now() WHERE id=$1', [f.scope.sessionId]);
  const address = agent.address();
  if (!address || typeof address === 'string') throw new Error('FIXTURE_AGENT_REQUIRED');
  const jobs = new InsightJobs(worker, new AiTemplateAgentClient(`http://127.0.0.1:${address.port}`),
    new ContentAssetService(worker, '', config));
  const runtime = createTestTaskEngine(worker, undefined, { insight: jobs });
  if (mode === 'interrupted before dispatch') {
    // Simulate a process loss after accepting the request but before saving a model intent.
    expect(await runtime.claim(id,randomUUID())).not.toBeNull();
    await root.query("UPDATE tasks SET lease_until=now()-interval '1 minute' WHERE id=$1",[id]);
    const scheduler = poolFor(loadTestConfig('scheduler', { ...process.env, DATABASE_URL: isolated(process.env.TEST_DATABASE_SCHEDULER_URL) }));
    try {
      await createTaskScheduler(scheduler,{publish:async()=>{}}).recover();
    } finally { await scheduler.end(); }
    expect((await root.query('SELECT state FROM tasks WHERE id=$1',[id])).rows[0].state).toBe('queued');
  }
  const attempt = await runtime.claim(id,randomUUID());
  expect(attempt).toBeTruthy();
  await runtime.execute(attempt!);
  expect((await root.query('SELECT state,error_code FROM tasks WHERE id=$1',[id])).rows[0]).toMatchObject({ state:'succeeded' });
  expect(await runtime.claim(id,randomUUID())).toBeNull();
  expect(calls.filter(call => call.key === id)).toHaveLength(1);
  expect((await f.get()).statusCode).toBe(401);
  const sessionId = randomUUID();
  await insertFixtureSession(root, f.scope.userId, sessionId);
  expect((await assets.getContentAsset({ ...f.scope, sessionId }, f.id)).parts.germination!.contentMarkdown).toBe(markdown);
});

it('lets only the owner retry a durable task after a device switch', async () => {
  const f = await fixture(), other = await fixture();
  const taskId = randomUUID(), retryPath = '/api/v1/tasks/' + taskId + '/retry';
  // The provider was unavailable before an external request was sent.
  await transaction(root, async tx => {
    const input = { assetId: f.id, title: f.asset.title, sourceRevision: f.asset.parts.raw!.partRevisionId,
      contentRevision: null, targetRevision: f.asset.parts.germination!.partRevisionId };
    await tx.query('INSERT INTO task_inputs(id,user_id,body) VALUES($1,$2,$3)', [taskId, f.scope.userId, JSON.stringify(input)]);
    await tx.query(`INSERT INTO tasks(id,user_id,kind,queue,state,input_id,external_reference,trace_id,
      max_attempts,attempt_no,error_code,retryable) VALUES($1,$2,'content-asset.insight','generation','failed',$1,$3,$4,
      1,1,'AI_TEMPLATE_EXECUTOR_UNAVAILABLE',true)`, [taskId, f.scope.userId, 'insight:' + f.id, f.scope.traceId]);
  });
  expect((await other.post(retryPath, randomUUID(), {})).statusCode).toBe(404);
  await root.query('UPDATE user_sessions SET revoked_at=now() WHERE id=$1', [f.scope.sessionId]);
  expect((await f.post(retryPath, randomUUID(), {})).statusCode).toBe(401);
  expect(calls.filter(c => c.key === taskId)).toHaveLength(0);
  const sessionId = randomUUID();
  const headers = { ...fixtureScopeHeaders(await insertFixtureSession(root, f.scope.userId, sessionId)), 'x-huahuo-auth-method': 'cookie' };
  const retry = await server.inject({ method: 'POST', url: retryPath, headers: { ...headers, 'x-idempotency-key': randomUUID() }, payload: {} });
  expect(retry.statusCode, retry.body).toBe(200);
  await settled(headers, taskId);
  expect(calls.filter(c => c.key === taskId)).toMatchObject([{ userId: f.scope.userId, sessionId:taskId, method: 'bearer' }]);
  expect((await root.query('SELECT body FROM task_inputs WHERE id=$1', [taskId])).rows[0].body).not.toContain(sessionId);
  expect((await assets.getContentAsset({ ...f.scope, sessionId }, f.id)).parts.germination!.contentMarkdown).toBe(markdown);
});

it('rejects expired and mismatched sessions without contacting the model or registering a task', async () => {
  const f = await fixture(), other = await fixture();
  await root.query("UPDATE user_sessions SET access_expires_at=now()-interval '1 second' WHERE id=$1", [f.scope.sessionId]);
  expect((await f.post()).statusCode).toBe(401);
  const res = await server.inject({ method: 'POST', url: f.path + '/insight',
    headers: { ...f.headers, 'x-huahuo-session-id': other.scope.sessionId, 'x-idempotency-key': randomUUID() } });
  expect(res.statusCode).toBe(401);
  expect((await root.query("SELECT 1 FROM tasks WHERE kind='content-asset.insight' AND user_id=$1", [f.scope.userId])).rowCount).toBe(0);
  expect(calls.filter(c => c.userId === f.scope.userId)).toHaveLength(0);
});

it('fences a Worker attempt whose lease expired after sending and recovers without a second remote dispatch', async () => {
  const f = await fixture(), resume = holdAgent();
  const taskId = await f.start(), taskPath = '/api/v1/tasks/' + taskId;
  await received(taskId);
  expect((await f.post(taskPath + '/cancel', randomUUID(), {})).statusCode).toBe(409);
  await root.query("UPDATE tasks SET lease_until='1900-01-01' WHERE id=$1", [taskId]);
  const scheduler = poolFor(loadTestConfig('scheduler', { ...process.env, DATABASE_URL: isolated(process.env.TEST_DATABASE_SCHEDULER_URL) }));
  const recovery=createTaskScheduler(scheduler,{publish:async()=>{}});
  try {
    await vi.waitFor(async()=>{
      await recovery.recover();
      expect((await root.query('SELECT state FROM tasks WHERE id=$1',[taskId])).rows[0].state).toBe('failed');
    },{timeout:5000,interval:50});
  } finally { await scheduler.end(); }
  resume();
  expect((await f.get(taskPath)).json().data.task).toMatchObject({
    state: 'failed', error: { code: 'INSIGHT_OUTCOME_UNKNOWN', retryable: false },
  });
  expect((await f.post(taskPath + '/retry', randomUUID(), {})).statusCode).toBe(409);
  expect(await engine.claim(taskId, randomUUID())).toBeNull();
  expect(calls.filter(c => c.key === taskId)).toHaveLength(1);
  expect((await f.insight()).contentMarkdown).toBe('');
});

it.each(['raw', 'germination'] as const)('does not overwrite a concurrent %s edit or commit a success record', async part => {
  const f = await fixture();
  const resume = holdAgent();
  const taskId = await f.start();
  await received(taskId);
  const edited = await assets.updateContentAsset(f.scope, f.id, {parts:{[part]:'用户的新内容'}}, f.asset.etag, randomUUID());
  const code = part === 'raw' ? 'AI_TEMPLATE_SOURCE_CHANGED' : 'INSIGHT_TARGET_CHANGED';
  resume();
  await settled(f.headers, taskId, code);
  expect((await assets.getContentAsset(f.scope, f.id)).etag).toBe(edited.etag);
  expect((await root.query('SELECT state FROM ai_template_runs WHERE id=$1', [taskId])).rows[0].state).toBe('failed');
  if (part === 'raw') {
    const next = await f.start();
    expect(next).not.toBe(taskId);
    await settled(f.headers, next);
    expect(calls.find(c => c.key === next)?.text).toBe('标题：材料\n\n用户的新内容');
  } else {
    expect((await f.post()).json().data.insightStatus).toBe('succeeded');
    expect((await f.insight()).contentMarkdown).toBe('用户的新内容');
  }
});

it('uses corrected audio text and fences another segment edit while keeping the raw revision in sync', async () => {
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
  const transcripts = new FunAsrTranscripts(api, config.appTokenSecret!, assets);
  const edit = (text: string, revision: number) =>
    transcripts.edit(f.scope, f.id, transcriptionId + ':0', { text, revision }, randomUUID());
  await edit('第一次校对', 0);
  const resume = holdAgent();
  const taskId = await f.start();
  await received(taskId);
  expect(calls.find(c => c.key === taskId)?.text).toBe('标题：材料\n\n第一次校对');
  await edit('第二次校对', 1);
  resume();
  await settled(f.headers, taskId, 'AI_TEMPLATE_SOURCE_CHANGED');
  const next = await f.start();
  await settled(f.headers, next);
  expect(calls.find(c => c.key === next)?.text).toBe('标题：材料\n\n第二次校对');
  const updated = (await assets.getContentAsset(f.scope, f.id)).parts.raw!;
  expect(updated.contentMarkdown).toBe('第二次校对');
  expect(updated.partRevisionId).not.toBe(f.asset.parts.raw!.partRevisionId);
});

it('reuses finished transcript text and segments and immediately reads corrections and speaker names', async () => {
  const f = await fixture('原始录音','',true);
  const resourceId=randomUUID(), transcriptionId=randomUUID();
  await transaction(root, async tx => {
    await tx.query(`INSERT INTO resources(resource_id,user_id,file_name,mime_type,size_bytes,object_key,object_version,storage_driver,status)
      VALUES($1,$2,'card.m4a','audio/mp4',10,$3,'1','local','ready')`, [resourceId,f.scope.userId,randomUUID()]);
    await tx.query("INSERT INTO content_asset_resource_refs(content_asset_id,resource_id,usage,ref_order) VALUES($1,$2,'original',0)",[f.id,resourceId]);
    await persistAudioTranscript(tx,{assetId:f.id,resourceId,transcriptionId,transcript:{
      text:'原始录音',durationSeconds:1,segments:[{startMs:0,endMs:1000,speakerId:'speaker1',text:'原始录音'}],
    }});
  });
  const path='/api/v1/content-assets/'+f.id;
  const query=vi.spyOn(pg.Client.prototype,'query');
  const count=(needle: string) => query.mock.calls.filter(([sql])=>typeof sql==='string' && sql.includes(needle)).length;
  const get=async (url: string) => {
    const response=await f.get(url);
    expect(response.statusCode,response.body).toBe(200);
    return response.json().data;
  };
  try {
    const beforeText=count("SELECT transcript->>'text' AS text");
    expect((await get(path+'/transcription')).text).toBe('原始录音');
    expect((await get(path+'/transcription/text')).text).toBe('原始录音');
    expect(count("SELECT transcript->>'text' AS text")).toBe(beforeText+1);

    const beforeDetail=count('SELECT transcript, content_revision::text');
    const detail=await get(path);
    expect(detail.content.transcription.segments[0].text).toBe('原始录音');
    expect((await get(path)).content.transcription.segments[0].text).toBe('原始录音');
    expect(count('SELECT transcript, content_revision::text')).toBe(beforeDetail+1);

    const edit = new FunAsrTranscripts(api,config.appTokenSecret!,assets);
    const corrected=await edit.edit(f.scope,f.id,transcriptionId+':0',{text:'校对后的内容',revision:0},randomUUID());
    expect((await get(path+'/transcription/text')).text).toBe('校对后的内容');
    expect((await get(path)).content.transcription.segments[0].text).toBe('校对后的内容');
    await edit.renameSpeaker(f.scope,f.id,{scope:'speaker',speakerId:'speaker1',speakerName:'同事'},corrected.etag,randomUUID());
    expect((await get(path)).content.transcription.segments[0].speakerName).toBe('同事');
  } finally { query.mockRestore(); }
});
