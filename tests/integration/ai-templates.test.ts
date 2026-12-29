import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import { PublishedTemplates } from '../../src/modules/ai-templates/published.js';
import { transaction } from '../../src/modules/identity/store.js';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildAdminServer } from '../../src/apps/admin.js';
import { buildApiServer } from '../../src/apps/api-server.js';
import { migrate } from '../../src/db/migrate.js';
import type { AiTemplateCatalog } from '../../src/modules/ai-templates/catalog.js';
import { ContentAssetService } from '../../src/modules/content-assets/service.js';
import { hashPassword } from '../../src/modules/identity/crypto.js';
import { poolFor } from '../../src/plugins/dependencies.js';
import { loadTestConfig } from '../sms-fixture.js';
import { fixtureScopeHeaders, insertFixtureSession, insertFixtureUser, testJwtEnv } from './jwt-fixture.js';

type SceneView = Awaited<ReturnType<AiTemplateCatalog['get']>>;
type AgentRequest = { prompt: string; text: string; stream: boolean };

const migrator = loadTestConfig('migrate', { ...process.env, DATABASE_URL: process.env.TEST_DATABASE_MIGRATION_URL });
const root = poolFor(migrator);
const fakeCalls: AgentRequest[] = [];
let hold: Promise<void> | undefined;
let arrived: (() => void) | undefined;
const upstream = createServer(async (request, reply) => {
  if (request.method !== 'POST' || request.url !== '/internal/v1/ai-template-runs'
      || !request.headers['x-huahuo-user-id'] || !request.headers['x-huahuo-session-id']
      || request.headers['x-huahuo-auth-method'] !== 'bearer' || !request.headers['x-trace-id']) {
    reply.writeHead(401).end();
    return;
  }
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk);
  const input = JSON.parse(Buffer.concat(chunks).toString()) as AgentRequest;
  fakeCalls.push(input);
  arrived?.();
  await hold;
  const text = input.text.endsWith('切换纲要样例') && input.prompt.includes('会议')
    ? '## 会议决议' : '花火生成结果';
  if (!input.stream) {
    reply.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ text }));
    return;
  }
  reply.writeHead(200, { 'content-type': 'application/x-ndjson' });
  const first = Buffer.from(JSON.stringify({ type: 'delta', text: '花火' }) + '\n');
  const split = first.indexOf(Buffer.from('花')) + 1;
  reply.write(first.subarray(0, split));
  await new Promise(resolve => setImmediate(resolve));
  reply.write(first.subarray(split));
  const terminal = input.text === '模型失败样例'
    ? { type: 'error', code: 'AI_TEMPLATE_GENERATION_FAILED' } : { type: 'result', text };
  reply.end(JSON.stringify(terminal) + '\n');
});

const adminOrigin = 'http://admin.test';
const fixtureAdminId = randomUUID();
let admin: Awaited<ReturnType<typeof buildAdminServer>>;
let api: Awaited<ReturnType<typeof buildApiServer>>;
let contentAssets: ContentAssetService;
let auth: Record<string, string>;
let fixture: Awaited<ReturnType<typeof account>>;

async function account() {
  const userId = await insertFixtureUser(root);
  const sessionId = randomUUID();
  const bearer = await insertFixtureSession(root, userId, sessionId);
  return { headers: fixtureScopeHeaders(bearer), scope: { userId, sessionId, traceId: randomUUID() } };
}

beforeAll(async () => {
  await migrate(migrator);
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const address = upstream.address();
  if (!address || typeof address === 'string') throw new Error('Missing fixture Agent listener');
  const apiConfig = loadTestConfig('api-server', {
    ...process.env, ...testJwtEnv, LOG_LEVEL: 'silent',
    APP_TOKEN_SECRET: 'ai-template-test-token-secret'.repeat(2), APP_PUBLIC_BASE_URL: 'http://api.test',
    DATABASE_URL: process.env.TEST_DATABASE_API_URL,
    HUAHUO_AGENT_BASE_URL: `http://127.0.0.1:${address.port}`,
  });
  const adminConfig = loadTestConfig('admin', {
    ...process.env, LOG_LEVEL: 'silent', ADMIN_SESSION_SECRET: 'ai-template-test-admin-secret'.repeat(2),
    ADMIN_PUBLIC_BASE_URL: adminOrigin, DATABASE_URL: process.env.TEST_DATABASE_ADMIN_URL,
  });
  api = await buildApiServer({ config: apiConfig });
  admin = await buildAdminServer({ config: adminConfig });
  const assetPool = poolFor(apiConfig);
  api.addHook('onClose', () => assetPool.end());
  contentAssets = new ContentAssetService(assetPool, apiConfig.appTokenSecret!,apiConfig);
  fixture = await account();

  const username = 'ai-template-' + randomUUID().slice(0, 8);
  const password = 'fixture-editor-password';
  await root.query("INSERT INTO admin_users(id,username,password_hash,role) VALUES($1,$2,$3,'operator')",
    [fixtureAdminId, username, await hashPassword(password)]);
  const login = await admin.inject({ method: 'POST', url: '/admin/api/v1/login', headers: { origin: adminOrigin }, payload: { username, password } });
  expect(login.statusCode).toBe(200);
  auth = { origin: adminOrigin, cookie: String(login.headers['set-cookie']).split(';')[0]!, 'x-csrf-token': login.json().data.csrfToken };
}, 20_000);

afterAll(async () => {
  try {
    await Promise.all([admin?.close(), api?.close()]);
    await root.query('DELETE FROM admin_sessions WHERE admin_id=$1', [fixtureAdminId]);
    await root.query('DELETE FROM admin_audit_events WHERE admin_id=$1', [fixtureAdminId]);
    await root.query('DELETE FROM admin_users WHERE id=$1', [fixtureAdminId]);
  } finally {
    await Promise.all([root.end(), new Promise<void>(resolve => upstream.close(() => resolve()))]);
  }
});

const editor = '/api/v1/ai-template-scenes/editor_polish/items';
const outline = '/api/v1/ai-template-scenes/content_asset_outline/items';
const adminEditor = '/admin/api/v1/ai-template-scenes/editor_polish';
const adminOutline = '/admin/api/v1/ai-template-scenes/content_asset_outline';
const runPath = () => `/api/v1/ai-template-runs`;
const editorBody = {
  sceneKey: 'editor_polish', itemKey: 'relation_peer', input: { text: '一段含有{{templateTitle}}和{{读者}}的原文' },
};
const generate = (payload: object, idempotency = randomUUID() as string, accept?: string) =>
  api.inject({
    method: 'POST', url: runPath(),
    headers: { ...fixture.headers, 'x-idempotency-key': idempotency, ...(accept ? { accept } : {}) }, payload,
  });

describe('AI template configuration against isolated PostgreSQL', () => {
  it('shares a committed catalog across roles, isolates releases and falls back on cache failure', async () => {
    const redis = new Redis(migrator.redisCacheUrl || process.env.REDIS_CACHE_URL!, {lazyConnect: true, enableOfflineQueue: false});
    const scope = (await account()).scope;
    const prefix = randomUUID();
    const apiTemplates = new PublishedTemplates(redis, prefix);
    const workerTemplates = new PublishedTemplates(redis, prefix);
    const scene = 'content_asset_outline';
    try {
      await redis.connect();
      expect(await apiTemplates.candidate(scene)).toBeUndefined();
      await expect(transaction(root, async tx => {
        await apiTemplates.read(tx, scene);
        throw new Error('ROLLBACK_FIXTURE');
      })).rejects.toThrow('ROLLBACK_FIXTURE');
      expect(await workerTemplates.candidate(scene)).toBeUndefined();

      const directory = await apiTemplates.directoryForSession(root, scope, scene);
      const candidate = await workerTemplates.candidate(scene);
      expect(candidate).toEqual({scene, ...directory});
      expect(await new PublishedTemplates(redis, prefix + '-next-release').candidate(scene)).toBeUndefined();
      const current = await transaction(root, tx => workerTemplates.read(tx, scene, candidate));
      expect(current).toMatchObject(directory);
      expect(current.catalog).toBe(candidate!.catalog);
      const stale = { ...candidate!, revision: directory.revision + 1, catalog: {...directory.catalog, title: 'stale'} };
      expect((await transaction(root, tx => workerTemplates.read(tx, scene, stale))).catalog).toEqual(directory.catalog);

      const cacheKey = prefix + ':published-template:v1:' + scene;
      expect(await redis.ttl(cacheKey)).toBeGreaterThan(0);
      await redis.set(cacheKey, 'broken', 'EX', 60);
      expect(await apiTemplates.directoryForSession(root, scope, scene)).toEqual(directory);
      expect(await workerTemplates.candidate(scene)).toEqual(candidate);
      await root.query('UPDATE user_sessions SET revoked_at=now() WHERE id=$1', [scope.sessionId]);
      await expect(apiTemplates.directoryForSession(root, scope, scene)).rejects.toMatchObject({statusCode:401});
      redis.disconnect();
      expect(await apiTemplates.directoryForSession(root, fixture.scope, scene)).toEqual(directory);
    } finally { redis.disconnect(); }
  });

  it('restricts the account positioning scene to one server template with no default prompt', async () => {
    const sceneKey = 'basic_positioning';
    const url = '/admin/api/v1/ai-template-scenes/' + sceneKey;
    const view = (await admin.inject({ url, headers: auth })).json().data as SceneView;
    expect(view.variables).toEqual([]);
    expect(view.draft.items).toMatchObject([{ kind: 'template', itemKey: sceneKey, enabled: false, prompt: '' }]);
    const item = view.draft.items[0]!;
    for (const items of [[], [{ ...item, itemKey: 'alternate' }], [{ ...item, enabled: true }]]) {
      const response = await admin.inject({ method: 'POST', url: url + '/publish', headers: auth,
        payload: { draftRevision: view.draftRevision, catalog: { ...view.draft, items } } });
      expect(response.statusCode).toBe(400);
    }
    expect((await api.inject({ url: '/api/v1/ai-template-scenes/' + sceneKey + '/items', headers: fixture.headers })).statusCode).toBe(400);
    expect((await generate({ sceneKey, itemKey: sceneKey, input: { text: 'fixture' } })).statusCode).toBe(400);
  });

  it('keeps deep insight configurable by operators and out of public template selection and execution', async () => {
    const sceneKey = 'content_asset_insight';
    const url = `/admin/api/v1/ai-template-scenes/${sceneKey}`;
    const view = (await admin.inject({ url, headers: auth })).json().data as SceneView;
    expect(view.variables).toEqual(['templateTitle', 'sourceTitle']);
    const item = view.draft.items[0];
    expect(item).toMatchObject({
      kind: 'template', itemKey: 'deep_insight', enabled: true, prompt: expect.stringContaining('Markdown'),
    });
    const invalid = await admin.inject({
      method: 'POST', url: url + '/publish', headers: auth,
      payload: { draftRevision: view.draftRevision, catalog: { ...view.draft, items: [] } },
    });
    expect(invalid.statusCode).toBe(400);
    const save = (draftRevision: number, catalog: object) => admin.inject({
      method: 'PUT', url: url + '/draft', headers: auth, payload: { draftRevision, catalog },
    });
    const edited = await save(view.draftRevision, {
      ...view.draft, items: [{ ...item, prompt: '分析{{sourceTitle}}，直接输出 Markdown。' }],
    });
    expect(edited.statusCode).toBe(200);
    expect(edited.json().data.hasUnpublishedDraft).toBe(true);
    expect((await save(edited.json().data.draftRevision, view.draft)).statusCode).toBe(200);

    const count = fakeCalls.length;
    const list = await api.inject({ url: `/api/v1/ai-template-scenes/${sceneKey}/items`, headers: fixture.headers });
    expect(list.statusCode).toBe(400);
    const run = await generate({ sceneKey, itemKey: 'deep_insight', input: { contentAssetId: randomUUID(), sourceRevision: randomUUID() } });
    expect(run.statusCode).toBe(400);
    expect(fakeCalls).toHaveLength(count);
  });

  it('publishes an operator draft atomically and chooses the response format per request', async () => {
    expect((await api.inject(editor)).statusCode).toBe(401);
    expect(api.swagger().paths?.['/api/v1/ai-template-runs']?.post).toMatchObject({
      description: expect.stringContaining('Accept: text/event-stream'),
      responses: { 200: { content: { 'application/json': expect.any(Object), 'text/event-stream': expect.any(Object) } } },
    });
    const list = await api.inject({ url: editor, headers: fixture.headers });
    expect(list.json().data).toMatchObject({
      displayLimit: 5, totalCount: 5,
      items: [expect.objectContaining({ kind: 'group', itemKey: 'relation_shift', childCount: 5 }),
        ...['deepen_needs', 'strengthen_differentiation', 'improve_opening', 'expand'].map(itemKey => expect.objectContaining({ itemKey }))],
    });
    const groupList = () => api.inject({ url: editor + '?parentKey=relation_shift', headers: fixture.headers });
    expect((await groupList()).json().data.items[0]).toMatchObject({ itemKey: 'relation_peer', title: '平等交流' });
    const invalidRun = await generate({ ...editorBody, itemKey: 'relation_shift' });
    expect(invalidRun.statusCode).toBe(404);

    const view = (await admin.inject({ url: adminEditor, headers: auth })).json().data as SceneView;
    const catalog = structuredClone(view.draft);
    const peer = catalog.items.find(item => item.itemKey === 'relation_peer');
    if (!peer || peer.kind !== 'template') throw new Error('Missing peer template');
    peer.title = '平等沟通';
    peer.prompt = '请按{{ templateTitle }}改写。语气：{{ tone.level-name }}。读者：{{读者}}。备注：{{未填写}}。标题：{{sourceTitle}}。';
    const edit = { draftRevision: view.draftRevision, catalog };
    const csrfFailure = await admin.inject({ method: 'PUT', url: adminEditor + '/draft', headers: { ...auth, 'x-csrf-token': 'invalid' }, payload: edit });
    expect(csrfFailure.statusCode).toBe(403);
    const saved = await admin.inject({ method: 'PUT', url: adminEditor + '/draft', headers: auth, payload: edit });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().data).toMatchObject({ hasUnpublishedDraft: true, publishedRevision: view.publishedRevision });
    expect((await groupList()).json().data.items[0].title).toBe('平等交流');
    const publish = (draftRevision: number) => admin.inject({
      method: 'POST', url: adminEditor + '/publish', headers: auth, payload: { draftRevision, catalog },
    });
    const version = saved.json().data.draftRevision;
    const published = await Promise.all([publish(version), publish(version)]);
    expect(published.map(response => response.statusCode).sort()).toEqual([200, 409]);
    const active = published.find(response => response.statusCode === 200)!.json().data as SceneView;
    expect(active.publishedRevision).toBe(view.publishedRevision + 1);
    expect((await groupList()).json().data.items[0]).toMatchObject({ title: '平等沟通' });
    expect((await groupList()).body).not.toContain('请按');

    const rejectedVariables = await generate({ ...editorBody, variables: { 读者: 123 } });
    expect(rejectedVariables.statusCode).toBe(400);
    expect(rejectedVariables.json().error.code).toBe('AI_TEMPLATE_VARIABLES_INVALID');

    const variables = {
      'tone.level-name': '自然', 读者: '同事', sourceTitle: '示例标题', templateTitle: '错误的模板标题',
      '未填写 ': '不匹配的同名字段', unused: '多余值',
    };
    const jsonBody = { ...editorBody, variables };
    const jsonKey = randomUUID();
    const json = await generate(jsonBody, jsonKey);
    expect(json.statusCode).toBe(200);
    expect(json.headers['content-type']).toContain('application/json');
    expect(json.headers.vary).toBe('Accept');
    expect(json.json().data).toMatchObject({
      state: 'succeeded', templateVersion: active.publishedRevision, result: { text: '花火生成结果' },
    });
    expect(fakeCalls.at(-1)).toEqual({
      prompt: '请按平等沟通改写。语气：自然。读者：同事。备注：。标题：示例标题。',
      text: editorBody.input.text,
      stream: false,
    });
    const jsonCalls = fakeCalls.length;
    const conflict = await generate({ ...jsonBody, variables: { ...variables, 读者: '朋友' } }, jsonKey);
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().error.code).toBe('IDEMPOTENCY_CONFLICT');
    const reorderedVariables = Object.fromEntries(Object.entries(variables).reverse());
    const sseReplay = await generate({ ...jsonBody, variables: reorderedVariables }, jsonKey, 'text/event-stream');
    expect(sseReplay.headers['content-type']).toContain('text/event-stream');
    expect(sseReplay.body).toContain('event: result\ndata:');
    expect(sseReplay.body).toContain('"runId":"' + json.json().data.runId + '"');
    expect(sseReplay.body).not.toContain('event: delta');
    expect(fakeCalls).toHaveLength(jsonCalls);

    const streamKey = randomUUID();
    const streamed = await generate(editorBody, streamKey, 'text/event-stream');
    expect(streamed.statusCode).toBe(200);
    expect(streamed.headers['content-type']).toContain('text/event-stream');
    expect(streamed.body).toContain('event: delta\ndata:');
    expect(streamed.body).toContain('"text":"花火"');
    expect(streamed.body).toContain('event: result\ndata:');
    expect(streamed.body).toContain('"text":"花火生成结果"');
    expect(fakeCalls).toHaveLength(jsonCalls + 1);
    expect(fakeCalls.at(-1)).toEqual({
      prompt: '请按平等沟通改写。语气：。读者：。备注：。标题：。', text: editorBody.input.text, stream: true,
    });
    const streamedCalls = fakeCalls.length;
    const jsonReplay = await generate({ ...editorBody, variables: {} }, streamKey, 'text/event-stream;q=0, application/json');
    expect(jsonReplay.headers['content-type']).toContain('application/json');
    expect(streamed.body).toContain('"runId":"' + jsonReplay.json().data.runId + '"');
    expect(fakeCalls).toHaveLength(streamedCalls);

    const failedBody = { ...editorBody, input: { text: '模型失败样例' } };
    const failedKey = randomUUID();
    const failedStream = await generate(failedBody, failedKey, 'text/event-stream, application/json');
    expect(failedStream.body).toContain('event: error\ndata:');
    expect(failedStream.body).not.toContain('event: result');
    const failedAttemptCount = fakeCalls.length;
    const failedReplay = await generate(failedBody, failedKey);
    expect(failedReplay.statusCode).toBe(502);
    expect(failedReplay.json().error.code).toBe('AI_TEMPLATE_GENERATION_FAILED');
    expect(fakeCalls).toHaveLength(failedAttemptCount);

    const restored = await admin.inject({
      method: 'POST', url: adminEditor + '/restore', headers: auth,
      payload: { draftRevision: active.draftRevision, version: view.publishedRevision },
    });
    expect(restored.statusCode).toBe(200);
    expect(restored.json().data.history[0]).toMatchObject({ restoredFrom: view.publishedRevision });
    expect((await groupList()).json().data.items[0].title).toBe('平等交流');
    const audit = await root.query(
      "SELECT action FROM admin_audit_events WHERE target_id='editor_polish' ORDER BY (reason::jsonb->>'draftRevision')::int",
    );
    expect(audit.rows.map(row => row.action)).toEqual(['ai_template.save', 'ai_template.publish', 'ai_template.restore']);
  });

  it('generates outlines from the published list, deduplicates requests and scopes results to the current raw revision', async () => {
    const listOperation = api.swagger().paths?.['/api/v1/ai-template-scenes/{sceneKey}/items']?.get;
    expect(listOperation).toMatchObject({
      summary: '读取 AI 模板列表',
      description: expect.stringContaining('content_asset_outline'),
    });
    const view = (await admin.inject({ url: adminOutline, headers: auth })).json().data as SceneView;
    const catalog = structuredClone(view.draft);
    const meeting = catalog.items.find(item => item.itemKey === 'work_meeting');
    if (!meeting || meeting.kind !== 'template') throw new Error('Missing meeting template');
    meeting.prompt = '使用{{templateTitle}}整理《{{sourceTitle}}》。受众为{{会议/受众}}。';
    const customTemplate = { ...meeting, itemKey: 'project_retrospective', title: '项目复盘' };
    catalog.items.push(customTemplate);
    const published = await admin.inject({
      method: 'POST', url: adminOutline + '/publish', headers: auth, payload: { draftRevision: view.draftRevision, catalog },
    });
    expect(published.statusCode).toBe(200);

    const list = await api.inject({ url: outline, headers: fixture.headers });
    expect(list.statusCode).toBe(200);
    const { data: options } = list.json<{ data: { items: { itemKey: string }[] } }>();
    expect(options).toMatchObject({
      sceneKey: 'content_asset_outline', parentKey: null,
      revision: published.json().data.publishedRevision,
      totalCount: options.items.length,
      items: expect.arrayContaining([
        expect.objectContaining({ itemKey: meeting.itemKey, kind: 'template', title: meeting.title }),
        expect.objectContaining({ itemKey: customTemplate.itemKey, kind: 'template', title: customTemplate.title }),
      ]),
    });
    const selected = options.items.find(item => item.itemKey === meeting.itemKey)!;
    const alternative = options.items.find(item => item.itemKey === customTemplate.itemKey)!;

    const contentAsset = await contentAssets.createContentAsset(fixture.scope, {
      sourceKind: 'home_upload', title: '会议笔记', parts: { raw: '会议需要确认三项决定。' },
    }, randomUUID());
    const input = { contentAssetId: contentAsset.contentAssetId, sourceRevision: contentAsset.parts.raw!.partRevisionId };
    const payload = {
      sceneKey: 'content_asset_outline', itemKey: selected.itemKey, input,
      variables: { '会议/受众': '业务组', templateTitle: '错误的模板标题', sourceTitle: '错误的资产标题' },
    };
    const statePath = `/api/v1/content-assets/${contentAsset.contentAssetId}/ai-outline-results`;
    const idempotency = randomUUID();
    const before = fakeCalls.length;
    const started = new Promise<void>(resolve => { arrived = resolve; });
    let finish!: () => void;
    hold = new Promise<void>(resolve => { finish = resolve; });
    const first = generate(payload, idempotency);
    try {
      await started;
      const pending = await generate(payload, idempotency);
      expect(pending.statusCode).toBe(202);
      expect(pending.json().data.state).toBe('running');
      const premature = await api.inject({
        method: 'PUT', url: `/api/v1/content-assets/${input.contentAssetId}/outline-selection`,
        headers: { ...fixture.headers, 'if-match': contentAsset.etag, 'x-idempotency-key': randomUUID() },
        payload: { runId: pending.json().data.runId },
      });
      expect(premature.statusCode).toBe(404);
      expect(premature.json().error.code).toBe('AI_TEMPLATE_RUN_NOT_FOUND');
      expect(fakeCalls).toHaveLength(before + 1);
      expect((await generate({ ...payload, itemKey: alternative.itemKey }, idempotency)).statusCode).toBe(409);
    } finally {
      arrived = undefined;
      finish();
      hold = undefined;
    }
    const success = (await first).json().data;
    expect(success).toMatchObject({ state: 'succeeded', result: { ...input, outlineMarkdown: '花火生成结果' } });
    expect(fakeCalls.at(-1)).toEqual({
      prompt: '使用工作会议整理《会议笔记》。受众为业务组。', text: '标题：会议笔记\n\n会议需要确认三项决定。', stream: false,
    });
    expect((await generate(payload, idempotency)).json().data).toEqual(success);
    expect(fakeCalls).toHaveLength(before + 1);
    expect((await api.inject({ url: statePath, headers: fixture.headers })).json().data.items).toEqual([
      expect.objectContaining({ runId: success.runId, itemKey: 'work_meeting' }),
    ]);
    const switched = await generate({ ...payload, itemKey: alternative.itemKey });
    expect(switched.statusCode).toBe(200);
    expect(switched.json().data).toMatchObject({
      itemKey: alternative.itemKey, state: 'succeeded', result: { ...input, outlineMarkdown: '花火生成结果' },
    });

    const foreign = await account();
    const detailPath = runPath() + '/' + success.runId;
    expect((await api.inject({ url: detailPath, headers: foreign.headers })).statusCode).toBe(404);
    expect((await api.inject({ url: detailPath, headers: fixture.headers })).json().data).toEqual(success);
    const applied = await api.inject({
      method: 'PATCH',
      url: `/api/v1/content-assets/${contentAsset.contentAssetId}`,
      headers: { ...fixture.headers, 'if-match': contentAsset.etag, 'x-idempotency-key': randomUUID() },
      payload: { parts: { outline: success.result.outlineMarkdown } },
    });
    expect(applied.statusCode).toBe(200);

    await contentAssets.updateContentAsset(fixture.scope, contentAsset.contentAssetId, { parts: { raw: '原文更新' } }, applied.json().data.etag, randomUUID());
    expect((await api.inject({ url: statePath, headers: fixture.headers })).json().data.items).toEqual([]);
    const stale = await generate(payload);
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error.code).toBe('AI_TEMPLATE_SOURCE_CHANGED');
  });

  it('omits the outline tab and selection from image detail even with a saved outline', async () => {
    const asset = await contentAssets.createContentAsset(fixture.scope, {
      assetKind: 'image', sourceKind: 'home_upload', title: '图片笔记', parts: { raw: '图片解读正文' },
    }, randomUUID());
    const input = { contentAssetId: asset.contentAssetId, sourceRevision: asset.parts.raw!.partRevisionId };
    const path = `/api/v1/content-assets/${asset.contentAssetId}`;
    const run = await generate({ sceneKey: 'content_asset_outline', itemKey: 'work_meeting', input });
    expect(run.statusCode).toBe(200);
    const { runId, result } = run.json().data;
    const selected = await api.inject({
      method: 'PUT', url: path + '/outline-selection',
      headers: { ...fixture.headers, 'if-match': asset.etag, 'x-idempotency-key': randomUUID() }, payload: { runId },
    });
    expect(selected.statusCode).toBe(200);
    const updated = selected.json().data;
    expect(updated.outlineSelection.runId).toBe(runId);
    expect(updated.parts.outline.contentMarkdown).toBe(result.outlineMarkdown);

    const response = await api.inject({ url: path, headers: fixture.headers, query: { revisionId: updated.contentAssetRevisionId } });
    expect(response.statusCode).toBe(200);
    const detail = response.json().data;
    expect(detail.parts).toEqual([{ part: 'raw', title: '内容' }, { part: 'germination', title: '深度洞察' }]);
    expect(detail).not.toHaveProperty('outlineSelection');
    expect(detail.content.text).toBe('图片解读正文');
    expect(detail.rawPartRevisionId).toBe(input.sourceRevision);
    const outline = await api.inject({ url: path + '/parts/outline', headers: fixture.headers });
    expect(outline.json().data).toMatchObject({ status: 'ready', contentMarkdown: result.outlineMarkdown });
  });

  it('reopens the exact selected run and switches between saved outlines without another generation', async () => {
    const asset = await contentAssets.createContentAsset(fixture.scope, {
      sourceKind: 'home_upload', title: '会议', parts: { raw: '切换纲要样例' },
    }, randomUUID());
    const input = { contentAssetId: asset.contentAssetId, sourceRevision: asset.parts.raw!.partRevisionId };
    const path = `/api/v1/content-assets/${asset.contentAssetId}`;
    const read = async (suffix = '') => {
      const response = await api.inject({ url: path + suffix, headers: fixture.headers });
      expect(response.statusCode).toBe(200);
      return response.json().data;
    };
    const run = async (itemKey: string, title: string) => {
      const response = await generate({ sceneKey: 'content_asset_outline', itemKey, input });
      expect(response.statusCode).toBe(200);
      const { runId, templateVersion, result } = response.json().data;
      return { selection: { runId, itemKey, templateVersion, sourceRevision: input.sourceRevision }, markdown: result.outlineMarkdown, title };
    };
    const select = (runId: string, etag: string, key = randomUUID()) => api.inject({
      method: 'PUT', url: path + '/outline-selection',
      headers: { ...fixture.headers, 'if-match': etag, 'x-idempotency-key': key }, payload: { runId },
    });
    const apply = async (saved: Awaited<ReturnType<typeof run>>, etag: string, key = randomUUID()) => {
      const response = await select(saved.selection.runId, etag, key);
      expect(response.statusCode).toBe(200);
      const updated = response.json().data;
      expect(updated.outlineSelection).toEqual(saved.selection);
      expect(updated.parts.outline.contentMarkdown).toBe(saved.markdown);
      expect(await read('/parts/outline')).toMatchObject({
        part: 'outline', title: saved.title, contentMarkdown: saved.markdown, status: 'ready', etag: updated.etag,
      });
      expect(await read()).toMatchObject({
        outlineSelection: saved.selection, etag: updated.etag,
        parts: expect.arrayContaining([expect.objectContaining({ part: 'outline', title: saved.title })]),
      });
      return updated;
    };

    const defaultParts = [
      { part: 'raw', title: '内容' }, { part: 'outline', title: '纲要' }, { part: 'germination', title: '深度洞察' },
    ];
    expect((await read()).parts).toEqual(defaultParts);
    expect(await read()).toMatchObject({rawPartRevisionId: input.sourceRevision, contentStatus:'ready'});
    expect(await read('/parts/outline')).toMatchObject({status:'processing',taskId:expect.any(String),error:null});
    const meeting = await run('work_meeting', '工作会议');
    expect(await read()).toMatchObject({ etag: asset.etag, outlineSelection: null, parts: defaultParts });
    const key = randomUUID();
    const first = await apply(meeting, asset.etag, key);
    const review = await run('personal_review', '个人复盘');
    expect(review.markdown).not.toBe(meeting.markdown);
    expect((await read()).parts).toEqual(expect.arrayContaining([
      expect.objectContaining({ part: 'outline', title: meeting.title }),
    ]));
    expect((await select(meeting.selection.runId, asset.etag, key)).json().data.etag).toBe(first.etag);
    const conflict = await select(review.selection.runId, asset.etag, key);
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().error.code).toBe('IDEMPOTENCY_CONFLICT');
    expect((await select(review.selection.runId, asset.etag)).statusCode).toBe(412);

    const latest = await run('work_meeting', '工作会议');
    expect(latest.selection.runId).not.toBe(meeting.selection.runId);
    expect(latest.markdown).toBe(meeting.markdown);
    expect(await read()).toMatchObject({ etag: first.etag, outlineSelection: meeting.selection });
    const results = (await read('/ai-outline-results')).items;
    expect(results).toHaveLength(2);
    expect(results).toEqual(expect.arrayContaining([
      expect.objectContaining({ runId: latest.selection.runId, itemKey: 'work_meeting' }),
      expect.objectContaining({ runId: review.selection.runId, itemKey: 'personal_review' }),
    ]));
    const calls = fakeCalls.length;
    const replacement = await apply(latest, first.etag);
    expect(replacement.etag).not.toBe(first.etag);
    expect(replacement.contentCursor).not.toBe(first.contentCursor);
    const switched = await apply(review, replacement.etag);
    const back = await apply(latest, switched.etag);

    const edit = await api.inject({
      method: 'PATCH', url: path, payload: { parts: { outline: '手动修改' } },
      headers: { ...fixture.headers, 'if-match': back.etag, 'x-idempotency-key': randomUUID() },
    });
    expect(edit.statusCode).toBe(200);
    expect(await read()).toMatchObject({ outlineSelection: latest.selection });
    expect(await read('/parts/outline')).toMatchObject({title:latest.title,contentMarkdown:'手动修改'});
    expect((await select(review.selection.runId, back.etag)).statusCode).toBe(412);
    expect((await read('/ai-outline-results')).items).toEqual(results);
    const restored = await apply(review, edit.json().data.etag);
    const changed = await contentAssets.updateContentAsset(fixture.scope, asset.contentAssetId,
      { parts: { raw: '更新后的会议内容' } }, restored.etag, randomUUID());
    expect((await read('/ai-outline-results')).items).toEqual([]);
    const stale = await select(latest.selection.runId, changed.etag);
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error.code).toBe('AI_TEMPLATE_SOURCE_CHANGED');
    expect(await read()).toMatchObject({
      etag: changed.etag, outlineSelection: review.selection,
      parts: expect.arrayContaining([expect.objectContaining({ part: 'outline', title: review.title })]),
    });
    expect(fakeCalls).toHaveLength(calls);

    const scene = (await admin.inject({ url: adminOutline, headers: auth })).json().data as SceneView;
    const catalog = structuredClone(scene.draft);
    const renamed = catalog.items.find(item => item.itemKey === review.selection.itemKey)!;
    renamed.title = '新版个人复盘';
    const published = await admin.inject({
      method: 'POST', url: adminOutline + '/publish', headers: auth, payload: { draftRevision: scene.draftRevision, catalog },
    });
    expect(published.statusCode).toBe(200);
    try {
      expect((await read()).parts).toEqual(expect.arrayContaining([
        expect.objectContaining({ part: 'outline', title: review.title }),
      ]));
    } finally {
      const restore = await admin.inject({
        method: 'POST', url: adminOutline + '/restore', headers: auth,
        payload: { draftRevision: published.json().data.draftRevision, version: scene.publishedRevision },
      });
      expect(restore.statusCode).toBe(200);
    }
  });

  it('rejects runs from another asset, account or scene without changing the target', async () => {
    const foreign = await account();
    const create = (owner: typeof fixture) => contentAssets.createContentAsset(owner.scope,
      { sourceKind: 'home_upload', title: '笔记', parts: { raw: '同一份原文' } }, randomUUID());
    const mine = await create(fixture);
    const other = await create(fixture);
    const theirs = await create(foreign);
    const outlineRun = await generate({
      sceneKey: 'content_asset_outline', itemKey: 'smart_outline',
      input: { contentAssetId: mine.contentAssetId, sourceRevision: mine.parts.raw!.partRevisionId },
    });
    const runId = outlineRun.json().data.runId;
    const editorRunId = (await generate(editorBody)).json().data.runId;
    const select = (owner: typeof fixture, asset: typeof mine, id: string) => api.inject({
      method: 'PUT', url: `/api/v1/content-assets/${asset.contentAssetId}/outline-selection`,
      headers: { ...owner.headers, 'if-match': asset.etag, 'x-idempotency-key': randomUUID() }, payload: { runId: id },
    });
    expect((await select(foreign, mine, runId)).statusCode).toBe(404);
    for (const [owner, target, id] of [[fixture, other, runId], [foreign, theirs, runId], [fixture, mine, editorRunId]] as const) {
      const rejected = await select(owner, target, id);
      expect(rejected.statusCode).toBe(404);
      expect(rejected.json().error.code).toBe('AI_TEMPLATE_RUN_NOT_FOUND');
      expect((await contentAssets.getContentAsset(owner.scope, target.contentAssetId)).etag).toBe(target.etag);
    }
  });

  it('saves scene constants immediately, independently of template publication and rollback', async () => {
    const read = async () => (await admin.inject({ url: adminEditor, headers: auth })).json().data as SceneView;
    const original = await read();
    const catalog = structuredClone(original.draft);
    const peer = catalog.items.find(item => item.itemKey === 'relation_peer');
    if (!peer || peer.kind !== 'template') throw new Error('Missing peer template');
    peer.prompt = '{{公共规则}} 读者：{{读者}}';
    const constants = [{ name: '公共规则', value: '按{{templateTitle}}修改；时间：{{currentTime}}；只做最小必要修改。' }];
    const save = (value = constants, headers = auth) => admin.inject({ method: 'PUT',
      url: adminEditor + '/constants', headers, payload: { constants: value } });
    let current = original;
    try {
      const published = await admin.inject({ method: 'POST', url: adminEditor + '/publish', headers: auth,
        payload: { draftRevision: current.draftRevision, catalog } });
      expect(published.statusCode).toBe(200);
      current = published.json().data;
      expect((await save(constants, { ...auth, 'x-csrf-token': 'invalid' })).statusCode).toBe(403);
      const saved = await save();
      expect(saved.statusCode, saved.body).toBe(200);
      expect((await read())).toMatchObject({ constants, draftRevision: current.draftRevision,
        publishedRevision: current.publishedRevision, draft: catalog });
      const before = Date.now();
      const key = randomUUID();
      const body = { ...editorBody, variables: { 公共规则: 'forged', currentTime: 'forged', 读者: '作者' } };
      const generated = await generate(body, key, 'text/event-stream');
      expect(generated.body).toContain('event: result');
      const prompt = fakeCalls.at(-1)!.prompt;
      expect(prompt).toMatch(/^按平等交流修改；时间：\d{4}-.*Z；只做最小必要修改。 读者：作者$/u);
      const timestamp = prompt.split('时间：')[1]!.split('；')[0]!;
      expect(Date.parse(timestamp)).toBeGreaterThanOrEqual(before);
      expect(Date.parse(timestamp)).toBeLessThanOrEqual(Date.now());
      const count = fakeCalls.length;
      await save([{ name: '公共规则', value: '新规则' }]);
      await generate(body, key);
      expect(fakeCalls).toHaveLength(count);
      await generate(editorBody);
      expect(fakeCalls.at(-1)?.prompt).toBe('新规则 读者：');
      const restored = await admin.inject({ method: 'POST', url: adminEditor + '/restore', headers: auth,
        payload: { draftRevision: current.draftRevision, version: original.publishedRevision } });
      expect(restored.statusCode).toBe(200);
      current = restored.json().data;
      expect(current.constants).toEqual([{ name: '公共规则', value: '新规则' }]);
      const invalid = await save([{ name: '循环', value: '{{循环}}' }]);
      expect(invalid.statusCode).toBe(400);
      expect(invalid.json().error.code).toBe('AI_TEMPLATE_CONSTANTS_INVALID');
      expect((await read()).constants).toEqual(current.constants);
      const unsupported = await admin.inject({ method: 'PUT', url: adminEditor.replace('editor_polish', 'content_asset_insight') + '/constants',
        headers: auth, payload: { constants } });
      expect(unsupported.statusCode).toBe(400);
    } finally {
      await save(original.constants);
      await admin.inject({ method: 'POST', url: adminEditor + '/publish', headers: auth,
        payload: { draftRevision: current.draftRevision, catalog: original.draft } });
    }
  });

});
