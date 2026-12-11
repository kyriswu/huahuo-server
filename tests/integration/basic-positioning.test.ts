import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { buildApiServer } from '../../src/apps/api-server.js';
import { createTaskWorkers } from '../../src/apps/worker.js';
import { migrate } from '../../src/db/migrate.js';
import { BasicPositioning } from '../../src/modules/basic-positioning/service.js';
import type { Snapshot } from '../../src/modules/basic-positioning/questionnaire.js';
import { QueuePublisher } from '../../src/modules/tasks/publisher.js';
import { poolFor } from '../../src/plugins/dependencies.js';
import { loadTestConfig } from '../sms-fixture.js';
import { fixtureScopeHeaders, insertFixtureSession, insertFixtureUser, testJwtEnv } from './jwt-fixture.js';

const db = process.env.TEST_DATABASE_MIGRATION_URL;
const redis = process.env.REDIS_QUEUE_URL;
if (!db || new URL(db).hostname !== '127.0.0.1' || !/^\/huahuo_test_[a-z0-9_]+$/u.test(new URL(db).pathname)
  || !redis || new URL(redis).hostname !== '127.0.0.1' || Number(new URL(redis).pathname.slice(1)) < 10)
  throw new Error('ISOLATED_TEST_DB_AND_REDIS_REQUIRED');
const migrator = loadTestConfig('migrate', { DATABASE_URL: db });
const root = poolFor(migrator);
const secret = 'positioning-fixture'.repeat(2);
const base = '/api/v1/me/basic-positioning';
let api: Awaited<ReturnType<typeof buildApiServer>>;
let workers: ReturnType<typeof createTaskWorkers>;
let workerPool: ReturnType<typeof poolFor>;
let apiPool: ReturnType<typeof poolFor>;
let publisher: QueuePublisher;
const calls: { prompt: string; stream: boolean; input: Snapshot; session?: string }[] = [];
const result = {
  "facts": {
    "industry": {
      "value": "室内设计",
      "sourceAnswerIds": [
        "a1"
      ]
    },
    "productsOrServices": [
      {
        "value": "旧房改造",
        "sourceAnswerIds": [
          "a1"
        ]
      }
    ],
    "customerRegions": [
      {
        "value": "杭州",
        "sourceAnswerIds": [
          "a2"
        ]
      }
    ],
    "servedAudiences": [],
    "intendedAudiences": [],
    "intendedContentDirections": [],
    "strengths": [],
    "interests": [],
    "readingHabits": [],
    "workHistory": [],
    "educationMajor": null
  },
  "recommendations": {
    "targetAudiences": [
      {
        "value": "正在筹备旧房改造的杭州业主",
        "sourceAnswerIds": [
          "a1",
          "a2"
        ]
      }
    ],
    "contentDirections": [
      {
        "value": "旧房改造的开工准备",
        "sourceAnswerIds": [
          "a1"
        ]
      }
    ],
    "firstTopic": {
      "title": "旧房开工前要确认哪些事项？",
      "angle": "按拆除、水电和居住安排整理一份准备清单。",
      "sourceAnswerIds": [
        "a1"
      ]
    }
  }
};
let responseText = JSON.stringify(result);
let responseStatus = 200;
const agent = createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  const { prompt, stream, text } = JSON.parse(Buffer.concat(chunks).toString());
  calls.push({ prompt, stream, input: JSON.parse(text), session: String(req.headers['x-huahuo-session-id']) });
  res.writeHead(responseStatus, { 'content-type': 'application/json' }).end(JSON.stringify({ text: responseText }));
});

beforeAll(async () => {
  await migrate(migrator);
  await new Promise<void>(resolve => agent.listen(0, '127.0.0.1', resolve));
  const address = agent.address();
  if (!address || typeof address === 'string') throw new Error('FIXTURE_AGENT_REQUIRED');
  const env = { ...testJwtEnv, APP_ENV: 'test', LOG_LEVEL: 'error', WORKER_QUEUES: 'ai',
    REDIS_KEY_PREFIX: 'positioning-' + randomUUID(), REDIS_QUEUE_URL: redis, REDIS_CACHE_URL: process.env.REDIS_CACHE_URL,
    APP_TOKEN_SECRET: secret, APP_PUBLIC_BASE_URL: 'http://api.test', HUAHUO_AGENT_BASE_URL: 'http://127.0.0.1:' + address.port };
  const config = loadTestConfig('api-server', { ...env, DATABASE_URL: process.env.TEST_DATABASE_API_URL });
  api = await buildApiServer({ config });
  apiPool = poolFor(config);
  const worker = loadTestConfig('worker', { ...env, DATABASE_URL: process.env.TEST_DATABASE_WORKER_URL });
  workerPool = poolFor(worker);
  workers = createTaskWorkers(workerPool, worker);
  publisher = new QueuePublisher(loadTestConfig('scheduler', { ...env, DATABASE_URL: process.env.TEST_DATABASE_SCHEDULER_URL }));
  await vi.waitFor(() => expect(workers.healthy()).toBe(true));
}, 20000);

afterAll(async () => {
  await workers?.close();
  agent.closeAllConnections();
  agent.close();
  await Promise.all([api?.close(), apiPool?.end(), workerPool?.end(), publisher?.close(), root.end()]);
});

async function account(userId?: string) {
  const id = userId ?? await insertFixtureUser(root);
  const headers = fixtureScopeHeaders(await insertFixtureSession(root, id, randomUUID(), randomUUID()));
  return {
    scope: { userId: id, sessionId: headers['x-huahuo-session-id']!, traceId: randomUUID() },
    get: (url = base) => api.inject({ method: 'GET', url, headers }),
    write: (url: string, payload: Record<string, unknown>, key: string = randomUUID()) => api.inject({
      method: url.includes('/answers/') ? 'PUT' : 'POST', url, headers: { ...headers, 'idempotency-key': key }, payload,
    }),
  };
}
type Account = Awaited<ReturnType<typeof account>>;
const answer = (user: Account, question: string, text: string, expectedVersion: number, key?: string) =>
  user.write(base + '/answers/' + question, { answer: text, expectedVersion }, key);
const submit = (user: Account, expectedVersion: number) => user.write(base + '/analyses', { expectedVersion });
async function deliver(taskId: string, state: string) {
  const { rows: [delivery] } = await root.query(`SELECT o.id,o.task_id,o.attempts,t.queue FROM task_outbox o
    JOIN tasks t ON t.id=o.task_id WHERE t.id=$1 AND t.workspace_id IS NULL AND t.queue='ai' ORDER BY o.created_at DESC`, [taskId]);
  expect(delivery).toBeDefined();
  await publisher.publish(delivery);
  await vi.waitFor(async () => {
    const { rows } = await root.query('SELECT state,error_code FROM tasks WHERE id=$1', [taskId]);
    expect(rows[0], JSON.stringify(rows)).toMatchObject({ state });
  }, { interval: 50, timeout: 4000 });
}
async function publish(revision: number) {
  await root.query(`INSERT INTO ai_template_versions(scene_key,revision,catalog)
    SELECT scene_key,$1,jsonb_set(jsonb_set(draft,'{items,0,enabled}','true'),'{items,0,prompt}',to_jsonb($2::text))
    FROM ai_template_scenes WHERE scene_key='basic_positioning'`, [revision, 'fixture-' + revision]);
  await root.query("UPDATE ai_template_scenes SET published_revision=$1 WHERE scene_key='basic_positioning'", [revision]);
}

it('binds a bank, serializes first writes, resumes by account and invalidates the old branch', async () => {
  const user = await account(), second = await account(user.scope.userId), other = await account();
  expect((await user.get()).json().data).toMatchObject({ version: 0, report: null, currentQuestion: { id: 'business_intro' } });
  expect((await user.write(base + '/defer', { expectedVersion: 0, userId: other.scope.userId })).statusCode).toBe(400);
  const versions = await Promise.all([user, second].map(u => answer(u, 'business_intro', '我想做自媒体', 0)));
  expect(versions.map(r => r.statusCode).sort()).toEqual([200, 409]);
  expect((await second.get()).json().data.currentQuestion.text).toContain('是否已有');
  const key = randomUUID();
  const first = await answer(second, 'business_intro', '有', 1, key);
  expect(first.json().data.currentQuestion.id).toBe('customer_region');
  expect((await answer(second, 'business_intro', '有', 1, key)).json().data).toEqual(first.json().data);
  expect((await answer(second, 'business_intro', '没有', 1, key)).statusCode).toBe(409);
  expect((await answer(user, 'served_audience', '越序', 2)).statusCode).toBe(400);
  expect((await answer(user, 'customer_region', '杭州', 2)).statusCode).toBe(200);
  expect((await user.write(base + '/defer', { expectedVersion: 3 })).json().data.deferredAt).toBeTruthy();
  await root.query("UPDATE basic_positioning_questionnaire_versions SET is_current=false WHERE version='v1'");
  await root.query(`INSERT INTO basic_positioning_questionnaire_versions(version,definition,published_at,is_current)
    SELECT 'test-v2',definition,now(),true FROM basic_positioning_questionnaire_versions WHERE version='v1'`);
  try {
    expect((await second.get()).json().data).toMatchObject({ version: 4, questionnaireVersion: 'v1', currentQuestion: { id: 'product_service' } });
    expect((await other.get()).json().data).toMatchObject({ version: 0, questionnaireVersion: 'test-v2', answers: [] });
    const changed = await answer(user, 'business_intro', '暂时没有业务', 4);
    expect(changed.json().data).toMatchObject({ deferredAt: null, currentQuestion: { id: 'intended_audience' }, businessMode: 'no_business' });
    expect(changed.json().data.answers).toHaveLength(1);
    expect((await answer(user, 'customer_region', '杭州', 5)).statusCode).toBe(400);
    expect((await submit(user, 5)).statusCode).toBe(409);
  } finally {
    await root.query("UPDATE basic_positioning_questionnaire_versions SET is_current=false WHERE version='test-v2'");
    await root.query("UPDATE basic_positioning_questionnaire_versions SET is_current=true WHERE version='v1'");
  }
});

it('freezes the complete input, gates publication, retries safely, and promotes only the newest submission', async () => {
  const user = await account(), other = await account(), service = new BasicPositioning(apiPool, secret);
  const questions = ['business_intro', 'business_intro', 'customer_region', 'product_service', 'served_audience', 'sustainable_topics'];
  const texts = ['还在整理', '我做室内设计，主要接旧房改造。', '杭州', '装修', '业主', '施工'];
  for (const [i, id] of questions.entries()) {
    const res = await answer(user, id, texts[i]!, i);
    expect(res.statusCode, res.body).toBe(200);
  }
  expect((await submit(user, 6)).statusCode).toBe(503);
  expect(await service.readProfile(user.scope, r => r.facts)).toBeNull();
  await publish(2);
  try {
    const submissions = await Promise.all([submit(user, 6), submit(user, 6)]);
    for (const res of submissions) expect(res.statusCode, res.body).toBe(202);
    const task = submissions[0].json().data.taskId;
    expect(submissions[1].json().data.taskId).toBe(task);
    const taskUrl = '/api/v1/tasks/' + task;
    expect((await other.get(taskUrl)).statusCode).toBe(404);
    expect((await other.write(taskUrl + '/retry', {})).statusCode).toBe(404);
    await publish(3);
    expect((await answer(user, 'customer_region', '上海', 6)).statusCode).toBe(200);
    responseText = JSON.stringify({ ...result, facts: { ...result.facts, industry: { value: '错误', sourceAnswerIds: ['a99'] } } });
    await deliver(task, 'failed');
    expect((await user.get()).json().data.report).toBeNull();
    expect(calls[0]).toMatchObject({ prompt: 'fixture-2', stream: false, input: { businessMode: 'business', questionnaireVersion: 'v1' } });
    expect(calls[0]?.input.answers.map(x => x.answer)).toEqual(texts);
    expect(calls[0]?.input.answers.map(x => x.answerId)).toEqual(['a1','a2','a3','a4','a5','a6']);
    const second = await account(user.scope.userId);
    responseText = JSON.stringify(result);
    expect((await second.write(taskUrl + '/retry', {})).statusCode).toBe(200);
    await deliver(task, 'succeeded');
    expect(calls[1]).toEqual({ ...calls[0], session: second.scope.sessionId });
    const active = (await user.get()).json().data.report;
    expect(active).toMatchObject({ resultSchemaVersion: 'v1', ...result });
    expect(await service.readProfile(user.scope, r => r.facts.industry)).toEqual({
      analysisId: active.analysisId, resultSchemaVersion: 'v1', data: result.facts.industry,
    });
    expect(await service.readProfile(other.scope, r => r.facts)).toBeNull();
    await deliver(task, 'succeeded');
    const older = (await submit(user, 7)).json().data.taskId;
    expect((await answer(user, 'customer_region', '宁波', 7)).statusCode).toBe(200);
    const newest = (await submit(user, 8)).json().data.taskId;
    expect((await user.get()).json().data.report).toEqual(active);
    await deliver(newest, 'succeeded');
    const current = (await user.get()).json().data.report;
    expect(current.analysisId).not.toBe(active.analysisId);
    await deliver(older, 'succeeded');
    expect((await user.get()).json().data.report).toEqual(current);
    expect(calls.map(c => c.prompt)).toEqual(['fixture-2','fixture-2','fixture-3','fixture-3']);
    expect((await answer(user, 'customer_region', '北京', 8)).statusCode).toBe(200);
    const failed = (await submit(user, 9)).json().data.taskId;
    responseStatus = 503;
    await deliver(failed, 'failed');
    expect((await user.write('/api/v1/tasks/' + failed + '/retry', {})).statusCode).toBe(409);
    expect((await user.get()).json().data).toMatchObject({ report: current, latestTask: { state: 'failed' } });
    expect((await root.query("SELECT 1 FROM pg_constraint WHERE contype='f' AND connamespace='public'::regnamespace")).rows).toEqual([]);
  } finally {
    await root.query("UPDATE ai_template_scenes SET published_revision=1 WHERE scene_key='basic_positioning'");
    responseStatus = 200;
  }
}, 25000);

it('submits the seven-question branch and renews an expired session without losing its frozen answers', async () => {
  const user = await account(), device = await account(user.scope.userId);
  const ids = ['business_intro','intended_audience','content_direction','strengths','interests','reading','work_history','education_major'];
  const answers = ['还没有业务','新手','家居','设计','家装','设计书籍','设计实习','室内设计'];
  for (const [i, id] of ids.entries()) {
    const res = await answer(user, id, answers[i]!, i);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().data.currentQuestion?.id).toBe(ids[i + 1]);
  }
  await publish(4);
  const count = calls.length;
  try {
    const task = (await submit(user, 8)).json().data.taskId;
    const url = '/api/v1/tasks/' + task;
    await root.query('UPDATE user_sessions SET revoked_at=now() WHERE id=$1', [user.scope.sessionId]);
    await deliver(task, 'failed');
    expect(calls).toHaveLength(count);
    expect((await device.get(url)).json().data.task.error).toMatchObject({ code: 'AUTH_SESSION_EXPIRED', retryable: true });
    expect((await device.write(url + '/retry', {})).statusCode).toBe(200);
    responseText = JSON.stringify({
      facts: { industry: null, productsOrServices: [], customerRegions: [], servedAudiences: [],
        intendedAudiences: [{ value: '新手', sourceAnswerIds: ['a2'] }], intendedContentDirections: [],
        strengths: [], interests: [], readingHabits: [], workHistory: [], educationMajor: { value: '室内设计', sourceAnswerIds: ['a8'] } },
      recommendations: { targetAudiences: [], contentDirections: [], firstTopic: null },
    });
    await deliver(task, 'succeeded');
    const call = calls.at(-1)!;
    expect(call.input.businessMode).toBe('no_business');
    expect(call.input.answers.map(a => a.answer)).toEqual(answers);
    expect(call.session).toBe(device.scope.sessionId);
    expect((await device.get()).json().data.report).toMatchObject(JSON.parse(responseText));
  } finally {
    await root.query("UPDATE ai_template_scenes SET published_revision=1 WHERE scene_key='basic_positioning'");
    responseText = JSON.stringify(result);
  }
}, 15000);
