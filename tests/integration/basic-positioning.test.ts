import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { buildApiServer } from '../../src/apps/api-server.js';
import { createTaskWorkers } from '../../src/apps/worker.js';
import { createTaskScheduler } from '../../src/apps/task-workflows.js';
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
let schedulerPool: ReturnType<typeof poolFor>;
const calls: { prompt: string; stream: boolean; input: Snapshot; session?: string }[] = [];
const reportText = [
  '# 基础定位报告', '分享装修经验。', '## 你的内容适合谁听', '装修业主',
  '## 你可以持续讲什么', '施工准备', '## 建议从哪里讲起', '开工准备：准备清单',
  '## 还想问你一句', '最常见的问题是什么？',
].join('\n');
let responseText = reportText;
let responseStatus = 200;
let afterAgentDispatch:(()=>Promise<void>)|undefined;
const agent = createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  const { prompt, stream, text } = JSON.parse(Buffer.concat(chunks).toString());
  calls.push({ prompt, stream, input: JSON.parse(text), session: String(req.headers['x-huahuo-session-id']) });
  await afterAgentDispatch?.();
  res.writeHead(responseStatus, { 'content-type': 'application/json' }).end(JSON.stringify({ text: responseText }));
});

beforeAll(async () => {
  await migrate(migrator);
  await new Promise<void>(resolve => agent.listen(0, '127.0.0.1', resolve));
  const address = agent.address();
  if (!address || typeof address === 'string') throw new Error('FIXTURE_AGENT_REQUIRED');
  const env = { ...testJwtEnv, APP_ENV: 'test', LOG_LEVEL: 'error', WORKER_QUEUES: 'generation',
    REDIS_KEY_PREFIX: 'positioning-' + randomUUID(), REDIS_QUEUE_URL: redis, REDIS_CACHE_URL: process.env.REDIS_CACHE_URL,
    APP_TOKEN_SECRET: secret, APP_PUBLIC_BASE_URL: 'http://api.test', HUAHUO_AGENT_BASE_URL: 'http://127.0.0.1:' + address.port };
  const config = loadTestConfig('api-server', { ...env, DATABASE_URL: process.env.TEST_DATABASE_API_URL });
  api = await buildApiServer({ config });
  apiPool = poolFor(config);
  const worker = loadTestConfig('worker', { ...env, DATABASE_URL: process.env.TEST_DATABASE_WORKER_URL });
  workerPool = poolFor(worker);
  workers = createTaskWorkers(workerPool, worker);
  const schedulerConfig=loadTestConfig('scheduler',{...env,DATABASE_URL:process.env.TEST_DATABASE_SCHEDULER_URL});
  publisher=new QueuePublisher(schedulerConfig);
  schedulerPool=poolFor(schedulerConfig);
  await vi.waitFor(() => expect(workers.healthy()).toBe(true));
}, 20000);

afterAll(async () => {
  await workers?.close();
  agent.closeAllConnections();
  agent.close();
  await Promise.all([api?.close(), apiPool?.end(), workerPool?.end(), schedulerPool?.end(), publisher?.close(), root.end()]);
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

it('restricts the two writers to their own digital twin dimensions', async () => {
  for (const field of ['deep_positioning_markdown', 'language_style_markdown']) {
    await expect(workerPool.query(`UPDATE user_digital_twins SET ${field}=NULL WHERE false`))
      .rejects.toMatchObject({ code: '42501' });
  }
  await expect(workerPool.query('SELECT basic_positioning_profile FROM user_digital_twins WHERE false'))
    .rejects.toMatchObject({ code: '42501' });
  await expect(apiPool.query('UPDATE user_digital_twins SET basic_positioning_profile=NULL WHERE false'))
    .rejects.toMatchObject({ code: '42501' });
  await expect(apiPool.query('INSERT INTO user_digital_twins(user_id,basic_positioning_version) VALUES ($1,0)', [randomUUID()]))
    .rejects.toMatchObject({ code: '42501' });
});

const expected = {
  "business": [
    {"id":"customer_region","title":"你的客户主要在哪里？","description":"可以说说主要服务的城市或地区。","placeholder":"例如：主要服务杭州，也接全国的线上客户。"},
    {"id":"product_service","title":"你提供什么产品或服务？","description":"可以说说你做什么、怎么交付，有什么优势。","placeholder":"例如：帮餐饮店制作短视频，提供策划、拍摄和剪辑服务。"},
    {"id":"desired_customer","title":"你最想服务什么样的客户？","description":"可以说说他们是谁，有什么需求。","placeholder":"例如：想通过短视频获客，但没有拍摄团队的餐饮店老板。"},
    {"id":"sustainable_topics","title":"你能持续分享哪些内容？","description":"想想你的经验里，哪些能帮助这些客户。","placeholder":"例如：餐饮拍摄技巧、门店获客案例、老板出镜方法。"}
  ],
  "no_business": [
    {"id":"intended_audience","title":"你想把内容做给谁看？","description":"说说你想吸引哪些人，还没想好也没关系。","placeholder":"例如：刚入职场、想提升表达能力的年轻人。"},
    {"id":"content_direction","title":"你想做什么内容方向？","description":"说说你想分享的话题，没有方向也可以写“还没想好”。","placeholder":"例如：职场沟通、工作效率和个人成长。"},
    {"id":"strengths","title":"你擅长什么？","description":"可以说说你的技能，或别人经常找你帮忙的事。","placeholder":"例如：整理信息、写作，把复杂的事情讲清楚。"},
    {"id":"interests","title":"你平时关注什么？","description":"哪些话题是你经常看、经常聊的？","placeholder":"例如：心理学、科技产品和个人成长。"},
    {"id":"reading","title":"你平时有阅读习惯吗？","description":"可以分享一两本印象深刻的书，没有也没关系。","placeholder":"例如：《非暴力沟通》，让我更关注沟通和表达。"},
    {"id":"work_history","title":"你之前做过哪些工作？","description":"可以说说岗位、行业，以及主要做过的事。","placeholder":"例如：做过三年产品运营，负责用户活动和内容策划。"},
    {"id":"education_major","title":"你上学时学的是什么专业？","description":"说说专业名称，或主要学习的内容。","placeholder":"例如：新闻传播学，学过采访、写作和视频制作。"}
  ]
};
const texts = ['杭州','室内设计、旧房改造','业主','施工准备'];
function business(region = '杭州') {
  return { questionnaireVersion: 'v2', businessMode: 'business',
    answers: expected.business.map(({ id }, i) => ({ questionId: id, answer: i === 0 ? region : texts[i]! })) };
}
const submit = (user: Account, region = '杭州', key?: string) => user.write(base + '/analyses', business(region), key);
async function deliver(taskId: string, state: string) {
  const { rows: [delivery] } = await root.query(`SELECT o.id,o.task_id,o.attempts,t.queue FROM task_outbox o
    JOIN tasks t ON t.id=o.task_id WHERE t.id=$1 AND t.workspace_id IS NULL AND t.queue='generation' ORDER BY o.created_at DESC`, [taskId]);
  expect(delivery).toBeDefined();
  await publisher.publish(delivery);
  await vi.waitFor(async () => {
    const { rows } = await root.query('SELECT state,error_code FROM tasks WHERE id=$1', [taskId]);
    expect(rows[0], JSON.stringify(rows)).toMatchObject({ state });
  }, { interval: 50, timeout: 4000 });
}
async function publish(revision: number, prompt = 'fixture-' + revision) {
  await root.query(`INSERT INTO ai_template_versions(scene_key,revision,catalog)
    SELECT scene_key,$1,jsonb_set(jsonb_set(draft,'{items,0,enabled}','true'),'{items,0,prompt}',to_jsonb($2::text))
    FROM ai_template_scenes WHERE scene_key='basic_positioning'`, [revision, prompt]);
  await root.query("UPDATE ai_template_scenes SET published_revision=$1 WHERE scene_key='basic_positioning'", [revision]);
}

it('returns the exact 4 + 7 titles, hints and examples with no per-account progress', async () => {
  const user = await account();
  const path = base + '/questionnaire';
  expect((await api.inject({ method: 'GET', url: path })).statusCode).toBe(401);
  const response = await user.get(path);
  expect(response.statusCode, response.body).toBe(200);
  const withRules = (questions: typeof expected.business) => questions.map(q => ({ ...q, required: true, maxLength: 2000 }));
  expect(response.json().data).toEqual({ questionnaireVersion: 'v2',
    branches: { business: withRules(expected.business), no_business: withRules(expected.no_business) } });
  expect((await user.get(path)).json().data).toEqual(response.json().data);
  expect((await user.get()).json().data).toEqual({ latestTask: null, report: null });
  expect((await user.write(base + '/defer', { expectedVersion: 0 })).statusCode).toBe(404);
  expect((await user.write(base + '/answers/business_intro', { expectedVersion: 0, answer: '有' })).statusCode).toBe(404);
  expect((await root.query("SELECT to_regclass('public.basic_positioning_questionnaires') AS draft")).rows[0].draft).toBeNull();
  for (const payload of [{ expectedVersion: 1 }, { ...business(), businessMode: 'no_business' },
    { ...business(), answers: business().answers.slice(1) }, { ...business(), userId: randomUUID() }]) {
    expect((await user.write(base + '/analyses', payload)).statusCode).toBe(400);
  }
  expect((await user.write(base + '/analyses', { ...business(), questionnaireVersion: 'v1' })).statusCode).toBe(409);
  expect((await root.query('SELECT id FROM basic_positioning_analyses WHERE user_id=$1', [user.scope.userId])).rowCount).toBe(0);
});

it('freezes complete submissions, deduplicates by key and promotes only the newest submission', async () => {
  const user = await account(), other = await account(), service = new BasicPositioning(apiPool, secret);
  expect((await submit(user)).statusCode).toBe(503);
  expect(await service.readProfile(user.scope, r => r.facts)).toBeNull();
  await publish(2);
  try {
    const key = randomUUID();
    const submissions = await Promise.all([submit(user, '杭州', key), submit(user, '杭州', key)]);
    for (const res of submissions) expect(res.statusCode, res.body).toBe(202);
    const task = submissions[0].json().data.taskId;
    expect(submissions[1].json().data.taskId).toBe(task);
    const taskUrl = '/api/v1/tasks/' + task;
    expect((await other.get(taskUrl)).statusCode).toBe(404);
    expect((await other.write(taskUrl + '/retry', {})).statusCode).toBe(404);
    await publish(3);
    expect((await submit(user, '上海', key)).statusCode).toBe(409);
    responseText = JSON.stringify({ facts: {}, recommendations: {} });
    await deliver(task, 'failed');
    expect((await user.get()).json().data.report).toBeNull();
    expect(calls[0]).toMatchObject({ prompt: 'fixture-2', stream: false, input: { businessMode: 'business', questionnaireVersion: 'v2' } });
    expect(calls[0]?.input.answers.map(x => x.answer)).toEqual(texts);
    expect(calls[0]?.input.answers.map(x => x.answerId)).toEqual(['a1','a2','a3','a4']);
    expect(calls[0]?.input.answers.map(x => x.question)).toEqual(expected.business.map(q => q.title));
    const second = await account(user.scope.userId);
    responseText = reportText;
    expect((await second.write(taskUrl + '/retry', {})).statusCode).toBe(200);
    await deliver(task, 'succeeded');
    expect(calls[1]).toEqual({ ...calls[0], session: second.scope.sessionId });
    const active = (await user.get()).json().data.report;
    expect(active).toMatchObject({ resultSchemaVersion: 'v1', markdown: reportText,
      facts: { industry: null, customerRegions: [{ value: '杭州', sourceAnswerIds: ['a1'] }] } });
    expect(await service.readProfile(user.scope, r => r.facts.customerRegions)).toEqual({
      analysisId: active.analysisId, resultSchemaVersion: 'v1', data: active.facts.customerRegions,
    });
    expect(await service.readProfile(other.scope, r => r.facts)).toBeNull();
    await deliver(task, 'succeeded');
    const older = (await submit(user, '上海')).json().data.taskId;
    const newest = (await submit(user, '宁波')).json().data.taskId;
    expect((await user.get()).json().data.report).toEqual(active);
    await deliver(newest, 'succeeded');
    const current = (await user.get()).json().data.report;
    expect(current.analysisId).not.toBe(active.analysisId);
    await deliver(older, 'succeeded');
    expect((await user.get()).json().data.report).toEqual(current);
    const completed = await root.query(`SELECT a.id, a.completed_at IS NOT NULL AS done,
      t.basic_positioning_version AS version, t.basic_positioning_source_analysis_id AS source
      FROM basic_positioning_analyses a JOIN user_digital_twins t USING (user_id)
      WHERE a.user_id=$1 ORDER BY a.version`, [user.scope.userId]);
    expect(completed.rows).toHaveLength(3);
    for (const row of completed.rows) expect(row).toMatchObject({ done: true, version: '3', source: current.analysisId });
    expect(calls.map(c => c.prompt)).toEqual(['fixture-2','fixture-2','fixture-3','fixture-3']);
    const failed = (await submit(user, '北京')).json().data.taskId;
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
  const answers = ['新手','家居','设计','家装','设计书籍','设计实习','室内设计'];
  await publish(4);
  const count = calls.length;
  try {
    const task = (await user.write(base + '/analyses', { questionnaireVersion: 'v2', businessMode: 'no_business',
      answers: expected.no_business.map(({ id }, i) => ({ questionId: id, answer: answers[i] })) })).json().data.taskId;
    const url = '/api/v1/tasks/' + task;
    await root.query('UPDATE user_sessions SET revoked_at=now() WHERE id=$1', [user.scope.sessionId]);
    await deliver(task, 'failed');
    expect(calls).toHaveLength(count);
    expect((await device.get(url)).json().data.task.error).toMatchObject({ code: 'AUTH_SESSION_EXPIRED', retryable: true });
    expect((await device.get(url)).json().data.retryActions).toMatchObject([{action:'runtime',allowed:true}]);
    expect((await device.write(url + '/retry', {})).statusCode).toBe(200);
    responseText = reportText;
    await deliver(task, 'succeeded');
    const call = calls.at(-1)!;
    expect(call.input.businessMode).toBe('no_business');
    expect(call.input.answers.map(a => a.answer)).toEqual(answers);
    expect(call.session).toBe(device.scope.sessionId);
    expect((await device.get()).json().data.report).toMatchObject({
      markdown: reportText, facts: { intendedAudiences: [{ value: '新手', sourceAnswerIds: ['a1'] }],
        educationMajor: { value: '室内设计', sourceAnswerIds: ['a7'] } },
    });
  } finally {
    await root.query("UPDATE ai_template_scenes SET published_revision=1 WHERE scene_key='basic_positioning'");
    responseText = reportText;
  }
}, 15000);

it('hides runtime retry after an uncertain positioning dispatch loses its last lease',async()=>{
  await publish(7);
  const user=await account(),response=await submit(user),id=response.json().data.taskId,count=calls.length;
  const path='/api/v1/tasks/'+id;
  await root.query('UPDATE tasks SET max_attempts=1 WHERE id=$1',[id]);
  afterAgentDispatch=async()=>{
    await root.query("UPDATE tasks SET lease_until=clock_timestamp()-interval '2 seconds' WHERE id=$1",[id]);
    expect((await createTaskScheduler(schedulerPool,{publish:async()=>{}}).recover()).failures).toEqual([]);
  };
  try {
    await deliver(id,'failed');
    expect((await root.query('SELECT provider_started_at,completed_at FROM basic_positioning_analyses WHERE task_id=$1',[id])).rows[0])
      .toMatchObject({provider_started_at:expect.any(Date),completed_at:null});
    expect((await user.get(path)).json().data.retryActions).toMatchObject([{action:'runtime',allowed:false}]);
    expect((await user.write(path+'/retry',{})).statusCode).toBe(409);
    expect(calls).toHaveLength(count+1);
  } finally {
    afterAgentDispatch=undefined;
    await root.query("UPDATE ai_template_scenes SET published_revision=1 WHERE scene_key='basic_positioning'");
  }
});

it('stores the original Markdown and reads the same report across sessions without a second generation', async () => {
  const user = await account(), otherDevice = await account(user.scope.userId);
  const service = new BasicPositioning(apiPool, secret);
  const count = calls.length;
  const prompt = '用五个固定标题输出 Markdown《基础定位报告》，不输出 JSON。';
  const markdown = [
    '', '# 基础定位报告', '专注旧房翻新。', '## 你的内容适合谁听', '**准备装修的业主**',
    '## 你可以持续讲什么', '1. 进场准备', '2. 预算规划', '## 建议从哪里讲起',
    '开工第一天：从现场保护讲起。', '## 还想问你一句', '你最常被问到什么？', '',
  ].join('\r\n');
  await publish(5, prompt);
  try {
    await root.query(`INSERT INTO user_digital_twins
      (user_id,deep_positioning_version,deep_positioning_markdown,deep_positioning_source_thread_id,deep_positioning_updated_at)
      VALUES ($1,2,'原深度定位','thread',now())`, [user.scope.userId]);
    expect((await user.get()).json().data.report).toBeNull();
    responseText = markdown;
    const submitted = await submit(user);
    expect(submitted.statusCode).toBe(202);
    const taskId = submitted.json().data.taskId;
    await publish(6);
    await deliver(taskId, 'succeeded');
    expect(calls).toHaveLength(count + 1);
    expect(calls.at(-1)).toMatchObject({ prompt, stream: false, input: business() });
    const { report, latestTask } = (await otherDevice.get()).json().data;
    expect(latestTask).toMatchObject({ taskId, state: 'succeeded' });
    expect(report).toMatchObject({
      resultSchemaVersion: 'v1', markdown,
      facts: { industry: null, customerRegions: [{ value: '杭州', sourceAnswerIds: ['a1'] }],
        intendedAudiences: [{ value: '业主', sourceAnswerIds: ['a3'] }], servedAudiences: [] },
      recommendations: { targetAudiences: [{ value: '准备装修的业主' }],
        contentDirections: [{ value: '进场准备' }, { value: '预算规划' }],
        firstTopic: { title: '开工第一天', angle: '从现场保护讲起。' } },
    });
    expect((await service.readProfile(user.scope, r => r.markdown))?.data).toBe(markdown);
    const { rows } = await root.query(`SELECT a.prompt_version, a.answers_snapshot, t.*,
      a.completed_at=t.basic_positioning_updated_at AS same_time
      FROM basic_positioning_analyses a JOIN user_digital_twins t USING (user_id) WHERE a.task_id=$1`, [taskId]);
    expect(rows[0]).toMatchObject({ prompt_version: '5', answers_snapshot: business(), same_time: true,
      deep_positioning_version: 2, deep_positioning_markdown: '原深度定位', language_style_version: 0,
      basic_positioning_markdown: markdown, basic_positioning_source_analysis_id: report.analysisId,
      basic_positioning_version: '1', basic_positioning_result_schema_version: 'v1' });
    expect(rows[0].basic_positioning_profile).toEqual({ facts: report.facts, recommendations: report.recommendations });
    responseText = '# 基础定位报告\n不完整的输出';
    await deliver((await submit(user, '南京')).json().data.taskId, 'failed');
    expect((await user.get()).json().data).toMatchObject({
      report, latestTask: { error: { code: 'POSITIONING_RESULT_INVALID' } },
    });
    responseText = reportText;
    await deliver((await submit(user)).json().data.taskId, 'succeeded');
    const replacement = (await user.get()).json().data.report;
    expect(replacement.markdown).toBe(reportText);
    expect(replacement.analysisId).not.toEqual(report.analysisId);
  } finally {
    await root.query("UPDATE ai_template_scenes SET published_revision=1 WHERE scene_key='basic_positioning'");
    responseText = reportText;
  }
}, 15000);
