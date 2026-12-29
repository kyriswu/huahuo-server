import pg from 'pg';
import { Redis } from 'ioredis';
import { releaseCachePrefix } from '../../src/lib/cache-namespace.js';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import * as assetList from '../../src/modules/content-assets/content-asset-list.js';
import { buildApiServer } from '../../src/apps/api-server.js';
import { assetKinds } from '../../src/contracts/asset-kind.js';
import { migrate } from '../../src/db/migrate.js';
import { poolFor } from '../../src/plugins/dependencies.js';
import { ContentAssetService } from '../../src/modules/content-assets/service.js';
import { RuntimeSettings } from '../../src/modules/runtime-settings/service.js';
import { loadTestConfig as loadConfig } from '../sms-fixture.js';
import { fixtureScopeHeaders, insertFixtureSession, insertFixtureUser, testJwtEnv } from './jwt-fixture.js';

const migrationUrl = process.env.TEST_DATABASE_MIGRATION_URL;
const apiUrl = process.env.TEST_DATABASE_API_URL;
const redisUrls = [process.env.REDIS_CACHE_URL, process.env.REDIS_QUEUE_URL];
if (!migrationUrl || !apiUrl || !/^huahuo_test_/.test(new URL(migrationUrl).pathname.slice(1))
  || new URL(migrationUrl).hostname !== '127.0.0.1'
  || new URL(apiUrl).hostname !== '127.0.0.1'
  || new URL(apiUrl).pathname !== new URL(migrationUrl).pathname
  || redisUrls.some(url => !url || new URL(url).hostname !== '127.0.0.1' || Number(new URL(url).pathname.slice(1)) < 10)) {
  throw new Error('ISOLATED_DATABASE_REQUIRED');
}
const config = loadConfig('api-server', {
  ...testJwtEnv, APP_ENV: 'test', LOG_LEVEL: 'silent', DATABASE_URL: apiUrl,
  APP_TOKEN_SECRET: 'content-asset-pagination-fixture-'.repeat(3), APP_PUBLIC_BASE_URL: 'http://content-assets.test',
  REDIS_CACHE_URL: redisUrls[0], REDIS_QUEUE_URL: redisUrls[1],
  REDIS_KEY_PREFIX: 'content_asset_pagination_' + randomUUID().replaceAll('-', ''), METRICS_ENABLED: 'false',
  RAG_PROVIDER_MODE: 'disabled', BILLING_MODE: 'disabled',
  PROCESSING_NODES_CLOUD_CONTROL_ENABLED: 'false',
});
const migrationConfig = loadConfig('migrate', { APP_ENV: 'test', DATABASE_URL: migrationUrl });
const root = poolFor(migrationConfig), pool = poolFor(config);
const contentAssets = new ContentAssetService(pool, config.appTokenSecret!,config);
const userIds: string[] = [], contentAssetIds: string[] = [];

beforeAll(() => migrate(migrationConfig));
afterAll(async () => {
  try {
    await root.query('DELETE FROM content_asset_tags WHERE content_asset_id=ANY($1::uuid[])', [contentAssetIds]);
    await root.query('DELETE FROM asset_tags WHERE user_id=ANY($1::uuid[])', [userIds]);
    await root.query('DELETE FROM content_asset_parts WHERE content_asset_id=ANY($1::uuid[])', [contentAssetIds]);
    await root.query('DELETE FROM content_assets WHERE content_asset_id=ANY($1::uuid[])', [contentAssetIds]);
    await root.query('DELETE FROM content_events WHERE user_id=ANY($1::uuid[])', [userIds]);
    await root.query('DELETE FROM account_content_state WHERE user_id=ANY($1::uuid[])', [userIds]);
    await root.query('DELETE FROM api_idempotency WHERE scope=ANY($1::text[])', [userIds]);
    await root.query('DELETE FROM user_sessions WHERE user_id=ANY($1::uuid[])', [userIds]);
    await root.query('DELETE FROM users WHERE id=ANY($1::uuid[])', [userIds]);
  } finally {
    await Promise.all([pool.end(), root.end()]);
  }
});

async function fixture() {
  const userId = await insertFixtureUser(root), sessionId = randomUUID();
  userIds.push(userId);
  const bearer = await insertFixtureSession(root, userId, sessionId);
  return { bearer, scope: { userId, sessionId, traceId: randomUUID() } };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
async function seed(f: Fixture, count: number, spacing: 'seconds' | 'same' | 'microseconds' = 'seconds') {
  const interval = spacing === 'same' ? '0 seconds' : spacing === 'microseconds' ? '1 microsecond' : '1 second';
  const inserted = await root.query<{ content_asset_id: string }>(`INSERT INTO content_assets(content_asset_id,user_id,title,content_asset_revision_id,etag,created_at,updated_at)
    SELECT gen_random_uuid(),$1,'content-asset-'||i,gen_random_uuid(),'fixture-'||i,
      '2026-01-01T00:00:00.999999Z'::timestamptz-i*$3::interval,
      '2026-02-01T00:00:00.999999Z'::timestamptz+i*$3::interval
    FROM generate_series(1,$2::int)i RETURNING content_asset_id`,
  [f.scope.userId, count, interval]);
  contentAssetIds.push(...inserted.rows.map(row => row.content_asset_id));
  return (await root.query<{ content_asset_id: string }>(
    `SELECT n.content_asset_id FROM content_assets n WHERE user_id=$1
     ORDER BY n.created_at DESC,n.content_asset_id DESC`, [f.scope.userId],
  )).rows.map(row => row.content_asset_id);
}
async function pages(f: Fixture) {
  const result: Array<Awaited<ReturnType<ContentAssetService['listContentAssets']>>> = [];
  let cursor: string | undefined;
  do {
    const page = await contentAssets.listContentAssets(f.scope, cursor);
    result.push(page);
    // Bound the test if a broken cursor accidentally repeats a page forever.
    expect(result.length).toBeLessThanOrEqual(5);
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return result;
}
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

it('keeps the migrated asset kind constraint in sync with the shared enum', async () => {
  const { rows: [constraint] } = await root.query<{ definition: string }>(`SELECT pg_get_constraintdef(oid) AS definition
    FROM pg_constraint WHERE conrelid='public.content_assets'::regclass
      AND conname='content_assets_asset_kind_check' AND contype='c' AND convalidated`);
  expect(constraint).toBeDefined();
  const allowedKinds = Array.from(constraint!.definition.matchAll(/'([^']+)'::text/g), match => match[1]);
  expect(allowedKinds.sort()).toEqual([...assetKinds].sort());
});

it('returns 45 active contentAssets as 20, 20 and 5 without duplicates or missing items', async () => {
  const f = await fixture(), expected = await seed(f, 45);
  const result = await pages(f);
  expect(result.map(page => page.items.length)).toEqual([20, 20, 5]);
  expect(result.flatMap(page => page.items.map(item => item.contentAssetId))).toEqual(expected);
  expect(result[0]!.items[0]).toMatchObject({ title: 'content-asset-1', updatedAt: expect.any(String) });
  expect(result[0]!.nextCursor).toEqual(expect.any(String));
  expect(result[1]!.nextCursor).toEqual(expect.any(String));
  expect(result[2]!.nextCursor).toBeNull();
});

it('returns no next cursor for an empty page or exactly 20 contentAssets', async () => {
  const f = await fixture();
  const empty = await contentAssets.listContentAssets(f.scope);
  expect(empty.assetKinds.map(option => option.kind)).toEqual(assetKinds);
  expect(empty.sourceKinds).toHaveLength(6);
  expect(empty).toMatchObject({ items: [], nextCursor: null });
  await seed(f, 20);
  const page = await contentAssets.listContentAssets(f.scope);
  expect(page.items).toHaveLength(20);
  expect(page.nextCursor).toBeNull();
});

it('shares default card reads while checking each session and the committed account cursor', async () => {
  const owner = await fixture(), other = await fixture(), app = await buildApiServer({ config });
  const url = '/api/v1/content-assets', headers = fixtureScopeHeaders(owner.bearer);
  const get = () => app.inject({ url, headers });
  const reads = vi.spyOn(assetList, 'listContentAssetPage');
  try {
    const results = await Promise.all([get(), get(), get()]);
    expect(results.every(response => response.statusCode === 200)).toBe(true);
    expect(new Set(results.map(response => response.json().traceId)).size).toBe(3);
    expect(reads).toHaveBeenCalledTimes(1);
    const created = await contentAssets.createContentAsset(owner.scope, {
      title: 'Home', sourceKind: 'home_upload', parts: { raw: 'Hello' },
    }, randomUUID());
    contentAssetIds.push(created.contentAssetId);
    expect((await get()).json().data.items[0].contentAssetId).toBe(created.contentAssetId);
    expect((await app.inject({ url, headers: fixtureScopeHeaders(other.bearer) })).json().data.items).toEqual([]);
    expect((await app.inject({ url, headers, query: { contentAssetId: created.contentAssetId } })).statusCode).toBe(200);
    expect(reads).toHaveBeenCalledTimes(4);
    await contentAssets.deleteContentAsset(owner.scope, created.contentAssetId, created.etag, randomUUID());
    expect((await get()).json().data.items).toEqual([]);
    const deleted = await contentAssets.getContentAsset(owner.scope, created.contentAssetId);
    await contentAssets.deleteContentAsset(owner.scope, created.contentAssetId, deleted.etag, randomUUID(), true);
    expect((await get()).json().data.items).toHaveLength(1);
    await root.query('UPDATE user_sessions SET revoked_at=now() WHERE id=$1', [owner.scope.sessionId]);
    expect((await get()).statusCode).toBe(401);
    expect(reads).toHaveBeenCalledTimes(6);
  } finally { reads.mockRestore(); await app.close(); }
});

it('negotiates gzip for large lists and preserves the JSON page', async () => {
  const f = await fixture(), app = await buildApiServer({ config });
  await seed(f, 21);
  const url = '/api/v1/content-assets', headers = fixtureScopeHeaders(f.bearer);
  try {
    const compressed = await app.inject({ url, headers: {...headers, 'accept-encoding':'gzip'} });
    const plain = await app.inject({ url, headers: {...headers, 'accept-encoding':'gzip;q=0'} });
    expect(compressed.headers['content-encoding']).toBe('gzip');
    expect(plain.headers['content-encoding']).toBeUndefined();
    expect(compressed.headers.vary).toContain('Accept-Encoding');
    expect(JSON.parse(gunzipSync(compressed.rawPayload).toString()).data).toEqual(plain.json().data);
  } finally { await app.close(); }
});

it('filters before pagination, returns ordered options with labels and icons, and binds cursors to the filter', async () => {
  const f = await fixture(), ids = await seed(f, 43);
  const images = ids.filter((_, i) => i % 2 === 0);
  await root.query("UPDATE content_assets SET asset_kind='image' WHERE content_asset_id=ANY($1::uuid[])", [images]);
  const fileId = ids[1]!;
  await root.query("UPDATE content_assets SET asset_kind='file' WHERE content_asset_id=$1", [fileId]);
  const expected = (await root.query<{content_asset_id: string}>(
    "SELECT content_asset_id FROM content_assets WHERE user_id=$1 AND asset_kind='image' ORDER BY created_at DESC,content_asset_id DESC",
    [f.scope.userId],
  )).rows.map(row => row.content_asset_id);
  const app = await buildApiServer({config});
  const get = (query: Record<string, string | string[]>) => app.inject({url: '/api/v1/content-assets', headers: fixtureScopeHeaders(f.bearer), query});
  const filterOptions = [
    { kind: 'image', label: '图片', icon_url: '' },
    { kind: 'file', label: '文件', icon_url: '' },
    { kind: 'audio', label: '音频', icon_url: '' },
    { kind: 'link', label: '链接', icon_url: '' },
    { kind: 'creative', label: '文字', icon_url: '' },
  ];
  const sourceOptions = [
    { source: 'home_upload', label: '首页', kind: ['image', 'file', 'audio', 'link', 'creative'], icon_url: '' },
    { source: 'free_create', label: '自由创作', kind: ['creative'], icon_url: '' },
    { source: 'ai_chat', label: '聊天页', kind: ['image', 'file', 'creative'], icon_url: '' },
    { source: 'external_world', label: '外部世界', kind: ['link'], icon_url: '' },
    { source: 'daily_topic', label: '今日选题', kind: ['link'], icon_url: '' },
    { source: 'recorder_card', label: '录音卡', kind: ['audio'], icon_url: '' },
  ];
  try {
    const first = await get({assetKind: 'image'});
    expect(first.statusCode, first.body).toBe(200);
    const page = first.json().data;
    expect(page.assetKinds).toEqual(filterOptions);
    expect(page.sourceKinds).toEqual(sourceOptions);
    expect(page.items.map((item: {contentAssetId: string}) => item.contentAssetId)).toEqual(expected.slice(0, 20));
    const last = (await get({assetKind: 'image', cursor: page.nextCursor})).json().data;
    expect(last.assetKinds).toEqual(filterOptions);
    expect(last.sourceKinds).toEqual(sourceOptions);
    expect(last.items.map((item: {contentAssetId: string}) => item.contentAssetId)).toEqual(expected.slice(20));
    expect(last.nextCursor).toBeNull();
    expect((await get({assetKind: 'audio'})).json().data).toEqual({assetKinds: filterOptions, sourceKinds: sourceOptions, items: [], nextCursor: null});
    const all = (await get({})).json().data;
    expect(all.assetKinds).toEqual(filterOptions);
    expect(all.sourceKinds).toEqual(sourceOptions);
    const mixed = await get({assetKind: ['image', 'file']});
    expect(mixed.statusCode, mixed.body).toBe(200);
    const mixedPage = mixed.json().data;
    expect(mixedPage.items).toHaveLength(20);
    const tail = await get({assetKind: ['file', 'image', 'image'], cursor: mixedPage.nextCursor});
    expect(tail.statusCode, tail.body).toBe(200);
    expect(tail.json().data.nextCursor).toBeNull();
    const combined = [...mixedPage.items, ...tail.json().data.items];
    expect(combined.map(item => item.contentAssetId).sort()).toEqual([...images, fileId].sort());
    expect((await get({assetKind: ['image', 'unknown']})).statusCode).toBe(400);
    const invalidQueries: Record<string, string | string[]>[] = [
      {cursor: mixedPage.nextCursor, assetKind: ['image', 'audio']},
      {cursor: page.nextCursor}, {cursor: page.nextCursor, assetKind: 'file'}, {cursor: all.nextCursor, assetKind: 'image'},
    ];
    for (const query of invalidQueries) {
      const invalid = await get(query);
      expect(invalid.statusCode).toBe(400);
      expect(invalid.body).toContain('CONTENT_ASSET_CURSOR_INVALID');
    }
    expect((await get({assetKind: 'unknown'})).statusCode).toBe(400);
  } finally { await app.close(); }
});

it('matches a single keyword against the current raw body, title or owned tag before pagination', async () => {
  const owner = await fixture(), other = await fixture(), ids = await seed(owner, 25);
  const foreign = (await seed(other, 1))[0]!;
  const body = '前文'.repeat(1200) + '😀**复盘Echo%_**，下一步';
  await root.query(`INSERT INTO content_asset_parts(part_revision_id,content_asset_id,part,revision,content_markdown,content_sha256)
    SELECT gen_random_uuid(),id,CASE WHEN id=$2 THEN 'outline' ELSE 'raw' END,1,$3,$4
    FROM unnest($1::uuid[]) AS id`, [[...ids.slice(3, 22), ids[22], foreign], ids[22], body, createHash('sha256').update(body).digest('hex')]);
  await root.query("UPDATE content_assets SET title='复盘ECHO%_标题' WHERE content_asset_id=$1", [ids[2]]);
  for (const [userId, label, members] of [
    ...['a','b','c'].map(label => [owner.scope.userId, label, [ids[0]]] as const),
    [owner.scope.userId, '复盘Echo%_标签', [ids[0], ids[1], ids[2], ids[3]]],
    [owner.scope.userId, '复盘Echo%_第二个', [ids[1]]],
    [other.scope.userId, '复盘Echo%_其他账号', [ids[23]]],
  ] as const) {
    const tagId = randomUUID();
    await root.query("INSERT INTO asset_tags(tag_id,user_id,normalized_name,display_name,source) VALUES($1,$2,$3,$4,'manual')",
      [tagId, userId, label.toLowerCase(), label]);
    await root.query(`INSERT INTO content_asset_tags(content_asset_id,tag_id,source)
      SELECT id,$1,'manual' FROM unnest($2::uuid[]) AS id`, [tagId, members]);
  }
  const app = await buildApiServer({config});
  const get = (query: Record<string, string|string[]>) => app.inject({
    url: '/api/v1/content-assets', headers: fixtureScopeHeaders(owner.bearer), query,
  });
  try {
    const keyword = '复盘echo%_', filters = {assetKind: 'creative'};
    const first = await get({...filters, keyword: '  复盘ECHO%_ '});
    expect(first.statusCode, first.body).toBe(200);
    const {items, nextCursor: cursor} = first.json().data;
    expect(items).toHaveLength(20);
    expect(items[0].tags[3]).toEqual({displayName:'复盘Echo%_标签'});
    expect(items[0].match).toEqual({source:'tag',snippet:'复盘Echo%_标签',highlights:[{start:0,end:8}]});
    expect(items[2].match).toEqual({source:'title',snippet:'复盘ECHO%_标题',highlights:[{start:0,end:8}]});
    expect(items[3].match.source).toBe('tag');
    expect(items[4].preview).toBe('前文'.repeat(100));
    expect((await get({...filters, keyword})).json().data.items).toEqual(items);
    expect(cursor).toBeTypeOf('string');
    const last = (await get({...filters, keyword, cursor})).json().data;
    expect(last.nextCursor).toBeNull();
    expect([...items, ...last.items].map(row => row.contentAssetId).sort()).toEqual(ids.slice(0, 22).sort());
    for (const {match} of [...items.slice(4), ...last.items]) {
      expect(match.source).toBe('content');
      expect(match.snippet).toContain('😀复盘Echo%_，下一步');
      expect([...match.snippet].length).toBeLessThanOrEqual(120);
      const [{start,end}] = match.highlights;
      expect(match.snippet.slice(start,end)).toBe('复盘Echo%_');
    }
    const invalid: Record<string, string>[] = [{...filters, cursor}, {...filters, cursor, keyword: '复盘'}, {cursor, keyword}];
    for (const query of invalid) {
      expect((await get(query)).json().error.code).toBe('CONTENT_ASSET_CURSOR_INVALID');
    }
    expect((await get({keyword: '第二个'})).json().data.items).toMatchObject([{contentAssetId: ids[1]}]);
    expect((await get({keyword: '标题'})).json().data.items).toMatchObject([{contentAssetId: ids[2]}]);
    expect((await get({keyword: '前文'})).json().data.items).toHaveLength(19);
    const targeted = (await get({...filters, keyword, contentAssetId:[ids[1]!, ids[21]!, ids[22]!, foreign]})).json().data;
    expect(targeted.items.map((row:{contentAssetId:string})=>row.contentAssetId)).toEqual([ids[1],ids[21]]);
    expect(targeted.items[1].match).toEqual(last.items[1].match);
    expect(targeted.nextCursor).toBeNull();
    expect((await get({keyword: 'content%asset'})).json().data.items).toEqual([]);
    expect((await get({keyword, assetKind: 'image'})).json().data.items).toEqual([]);
    for (const value of ['', '   ', 'a'.repeat(101), 'a\0b']) expect((await get({keyword: value})).statusCode).toBe(400);
    expect((await get({name: keyword})).json().data.items).toMatchObject([{contentAssetId: ids[2]}]);
    expect((await get({name: keyword})).json().data.items[0]).not.toHaveProperty('match');
    expect((await get({})).json().data.items[0]).not.toHaveProperty('match');
    expect((await get({...filters, name: keyword, cursor})).json().error.code).toBe('CONTENT_ASSET_CURSOR_INVALID');
    expect((await get({name: keyword, keyword})).statusCode).toBe(400);
    const old = (await get({name: 'content-asset-'})).json().data;
    const decoded = JSON.parse(Buffer.from(old.nextCursor, 'base64url').toString());
    expect(decoded.nameKey).toBe(createHash('sha256').update('content-asset-').digest('hex'));
    expect((await get({name: 'CONTENT-ASSET-', cursor: old.nextCursor})).json().data.items).toHaveLength(4);
    expect((await get({keyword: 'content-asset-', cursor: old.nextCursor})).json().error.code).toBe('CONTENT_ASSET_CURSOR_INVALID');
  } finally { await app.close(); }
});

it('uses contentAsset ID to continue across equal creation timestamps', async () => {
  const f = await fixture(), expected = await seed(f, 43, 'same');
  const result = await pages(f);
  expect(result.map(page => page.items.length)).toEqual([20, 20, 3]);
  expect(result.flatMap(page => page.items.map(item => item.contentAssetId))).toEqual(expected);
});

it('keeps a processing asset in its original position, including across page boundaries', async () => {
  const f = await fixture(), expected = await seed(f, 45);
  const first = await contentAssets.listContentAssets(f.scope);
  const id = expected[25]!;
  await root.query("UPDATE content_assets SET asset_kind='audio',processing_status='ready',updated_at=now() WHERE content_asset_id=$1", [id]);
  const second = await contentAssets.listContentAssets(f.scope, first.nextCursor!);
  expect(second.items.map(item=>item.contentAssetId)).toEqual(expected.slice(20,40));
  expect(second.items.find(item=>item.contentAssetId===id)).toMatchObject({contentStatus:'ready',assetKind:'audio'});
  expect((await contentAssets.listContentAssets(f.scope)).items.map(item=>item.contentAssetId)).toEqual(expected.slice(0,20));
});

it('reads only requested active owned cards and applies the selected kind without paging', async () => {
  const f = await fixture(), other = await fixture(), ids = await seed(f, 45), [foreign] = await seed(other,1);
  const id = ids[38]!, deleted = ids[39]!, creative = ids[40]!;
  await root.query("UPDATE content_assets SET asset_kind='audio',processing_status='ready' WHERE content_asset_id=$1",[id]);
  await root.query("UPDATE content_assets SET state='deleted' WHERE content_asset_id=$1",[deleted]);
  const app = await buildApiServer({config});
  const get = (query:Record<string,string|string[]>) => app.inject({url:'/api/v1/content-assets',headers:fixtureScopeHeaders(f.bearer),query});
  const settings = vi.spyOn(RuntimeSettings.prototype,'enter');
  try {
    const result = await get({contentAssetId:[id,deleted,creative,foreign!,randomUUID(),id,id.toUpperCase()],assetKind:'audio'});
    expect(result.statusCode,result.body).toBe(200);
    expect(result.json().data).toMatchObject({items:[{contentAssetId:id,contentStatus:'ready'}],nextCursor:null});
    const first = (await get({})).json().data;
    expect((await get({contentAssetId:id,cursor:first.nextCursor})).statusCode).toBe(400);
    expect((await get({contentAssetId:ids.slice(0,21)})).statusCode).toBe(400);
    expect((await app.inject({url:'/api/v1/tasks/running',headers:fixtureScopeHeaders(f.bearer)})).statusCode).toBe(200);
    expect((await app.inject({url:'/api/v1/ai-template-scenes/editor_polish/items',headers:fixtureScopeHeaders(f.bearer)})).statusCode).toBe(200);
    expect((await app.inject({method:'POST',url:'/api/v1/ai-template-runs',headers:fixtureScopeHeaders(f.bearer),payload:{}})).statusCode).toBe(400);
    expect((await app.inject({url:'/api/v1/app-config/unknown',headers:fixtureScopeHeaders(f.bearer)})).statusCode).toBe(404);
    expect((await app.inject({url:'/api/v1/tasks/'+randomUUID()+'/events',headers:fixtureScopeHeaders(f.bearer)})).statusCode).toBe(404);
    expect(settings).not.toHaveBeenCalled();
  } finally { settings.mockRestore(); await app.close(); }
});

it('preserves PostgreSQL microseconds when the page boundary falls within one millisecond', async () => {
  const f = await fixture(), expected = await seed(f, 42, 'microseconds');
  const result = await pages(f);
  expect(result.map(page => page.items.length)).toEqual([20, 20, 2]);
  expect(result.flatMap(page => page.items.map(item => item.contentAssetId))).toEqual(expected);
});

it('continues after the previous page anchor is deleted', async () => {
  const f = await fixture(), expected = await seed(f, 25);
  const first = await contentAssets.listContentAssets(f.scope);
  await root.query('DELETE FROM content_assets WHERE content_asset_id=$1', [first.items.at(-1)!.contentAssetId]);
  const second = await contentAssets.listContentAssets(f.scope, first.nextCursor!);
  expect(second.items.map(item => item.contentAssetId)).toEqual(expected.slice(20));
  expect(second.nextCursor).toBeNull();
});

it('rejects malformed and cross-account cursors without exposing another user’s contentAssets', async () => {
  const f = await fixture(), other = await fixture();
  await seed(f, 21); const otherIds = await seed(other, 3);
  const first = await contentAssets.listContentAssets(f.scope);
  for (const cursor of [
    '', 'not-a-cursor', encode(null), encode({}),
    encode({ userId: f.scope.userId, updatedAt: '2026-01-01T00:00:00.000000Z', contentAssetId: randomUUID() }),
    encode({ userId: f.scope.userId, createdAt: 'not-a-date', contentAssetId: randomUUID() }),
    encode({ userId: f.scope.userId, createdAt: '2026-02-30T00:00:00.000000Z', contentAssetId: randomUUID() }),
    encode({ userId: f.scope.userId, createdAt: '2026-01-01T00:00:00.000000Z', contentAssetId: 'not-a-uuid' }),
  ]) await expect(contentAssets.listContentAssets(f.scope, cursor)).rejects.toMatchObject({ statusCode: 400, code: 'CONTENT_ASSET_CURSOR_INVALID' });
  await expect(contentAssets.listContentAssets(other.scope, first.nextCursor!)).rejects.toMatchObject({ statusCode: 400, code: 'CONTENT_ASSET_CURSOR_INVALID' });
  expect((await contentAssets.listContentAssets(other.scope)).items.map(item => item.contentAssetId)).toEqual(otherIds);
});

it('keeps SQL round trips bounded and independent of page length', async () => {
  const small = await fixture(), full = await fixture();
  await seed(small, 1); await seed(full, 21);
  await root.query("UPDATE content_assets SET asset_kind='link' WHERE user_id=ANY($1::uuid[])", [[small.scope.userId, full.scope.userId]]);
  const measure = async (f: Fixture) => {
    const client = await pool.connect(), original = client.query.bind(client);
    let count = 0;
    const spy = vi.spyOn(client, 'query').mockImplementation(((...args: unknown[]) => {
      count++;
      return (original as (...args: unknown[]) => unknown)(...args);
    }) as typeof client.query);
    const countedPool = { connect: async () => client } as unknown as typeof pool;
    try {
      const page = await new ContentAssetService(countedPool, config.appTokenSecret!).listContentAssets(f.scope);
      return { count, page };
    } finally { spy.mockRestore(); }
  };
  const one = await measure(small), twenty = await measure(full);
  expect(one.page.items).toHaveLength(1); expect(twenty.page.items).toHaveLength(20);
  expect(twenty.count).toBe(one.count);
  expect(twenty.count).toBeLessThanOrEqual(8);
});

it('returns full Markdown using one locked contentAsset lookup', async () => {
  const f = await fixture(), ids = await seed(f, 1), content = '完整正文\n'.repeat(2000);
  await root.query(`INSERT INTO content_asset_parts(part_revision_id,content_asset_id,part,revision,content_markdown,content_sha256)
    VALUES($1,$2,'raw',1,$3,$4)`, [randomUUID(), ids[0], content, createHash('sha256').update(content).digest('hex')]);
  const client = await pool.connect();
  const queries = vi.spyOn(client, 'query');
  const detailPool = { connect: async () => client } as unknown as typeof pool;
  try {
    const contentAsset = await new ContentAssetService(detailPool, config.appTokenSecret!).getContentAsset(f.scope, ids[0]!);
    expect(contentAsset.parts.raw!.contentMarkdown).toBe(content);
    const assetLookups = queries.mock.calls.map(([sql]) => sql).filter(sql => sql.includes('FROM content_assets asset'));
    expect(assetLookups).toHaveLength(1);
    expect(assetLookups[0]).toContain('FOR SHARE OF asset');
  } finally { queries.mockRestore(); }
});

it('returns the persisted asset kind and content status in both list and detail responses', async () => {
  const f = await fixture();
  const cases = [
    { assetKind: 'creative', sourceKind: 'manual', sourceId: null, contentStatus: 'draft' },
    { assetKind: 'creative', sourceKind: 'ai_chat', sourceId: null, contentStatus: 'ready' },
    { assetKind: 'image', sourceKind: 'link', sourceId: 'https://example.invalid/image.png', contentStatus: 'ready' },
    { assetKind: 'audio', sourceKind: 'recording', sourceId: null, contentStatus: 'processing' },
    { assetKind: 'link', sourceKind: 'manual', sourceId: 'https://example.invalid/article', contentStatus: 'failed' },
    { assetKind: 'link', sourceKind: 'link', sourceId: 'https://xhslink.com/a/preview', contentStatus: 'processing' },
    { assetKind: 'file', sourceKind: 'link', sourceId: 'https://example.invalid/report.pdf', contentStatus: 'processing' },
    { assetKind: 'file', sourceKind: 'import', sourceId: 'https://example.invalid/document', contentStatus: 'ready' },
  ];
  const ids = await seed(f, cases.length);
  for (const [index, item] of cases.entries()) {
    await root.query('UPDATE content_assets SET asset_kind=$2, source_kind=$3, source_id=$4, processing_status=$5 WHERE content_asset_id=$1',
      [ids[index], item.assetKind, item.sourceKind, item.sourceId, item.contentStatus]);
  }
  const app = await buildApiServer({ config });
  const url = '/api/v1/content-assets', headers = fixtureScopeHeaders(f.bearer);
  try {
    const list = await app.inject({ url, headers });
    expect(list.statusCode, list.body).toBe(200);
    expect(list.json().data.items).toEqual(cases.map((item, index) => expect.objectContaining({
      contentAssetId: ids[index], assetKind: item.assetKind, sourceKind: item.sourceKind, contentStatus: item.contentStatus,
      iconUrl: item.sourceId?.includes('xhslink.com') ? expect.stringContaining('xiaohongshu.com/') : null, subtitle: null,
    })));
    const audio = list.json().data.items.find((item: { assetKind: string }) => item.assetKind === 'audio');
    expect(audio.durationMs).toBe('0');
    expect(audio).not.toHaveProperty('originalResourceId');
    for (const [index, item] of cases.entries()) {
      const detail = await app.inject({ url: `${url}/${ids[index]}`, headers });
      expect(detail.statusCode, detail.body).toBe(200);
      const data = detail.json().data;
      expect(data).toMatchObject({
        contentAssetId: ids[index], assetKind: item.assetKind, sourceKind: item.sourceKind, contentStatus: item.contentStatus,
      });
      if (item.assetKind === 'audio') expect(data.durationMs).toBe('');
      else expect(data).not.toHaveProperty('durationMs');
      if (item.contentStatus === 'processing' || item.contentStatus === 'failed') expect(data.content).toBeNull();
      expect(data.iconUrl ?? null).toBe(list.json().data.items[index].iconUrl);
      expect(data).not.toHaveProperty('subtitle');
      if (item.assetKind === 'creative') expect(data.content).toEqual({ text: '', format: 'markdown', resources: [] });
      if (item.assetKind === 'image') expect(data.content).toMatchObject({ sourceUrl: item.sourceId, resources: [] });
      const tags = await app.inject({ url: `${url}/${ids[index]}/tags`, headers });
      expect(tags.statusCode, tags.body).toBe(200);
      expect(tags.json().data.processingStatus).toBe(item.contentStatus === 'ready' ? 'ready' : 'needs-processing');
    }
  } finally { await app.close(); }
});

it('persists link creation and returns ready content status for saved text and imported documents', async () => {
  const f = await fixture(), app = await buildApiServer({ config });
  const url = '/api/v1/content-assets', headers = fixtureScopeHeaders(f.bearer);
  const writes = [
    { title: 'Saved work', assetKind: 'creative', sourceKind: 'home_upload', expectedKind: 'creative' },
    { title: 'Explicit link', assetKind: 'link', sourceKind: 'home_upload', expectedKind: 'link' },
    { title: 'Daily link', sourceKind: 'daily_topic', expectedKind: 'link' },
    { title: 'Chat image', assetKind: 'image', sourceKind: 'ai_chat', expectedKind: 'image' },
  ];
  const assertSaved = async (id: string, assetKind: string, content: Record<string, unknown>, sourceKind='home_upload') => {
    contentAssetIds.push(id);
    expect((await root.query('SELECT asset_kind,source_kind FROM content_assets WHERE content_asset_id=$1', [id])).rows)
      .toEqual([{ asset_kind: assetKind, source_kind: sourceKind }]);
    const detail = await app.inject({ url: `${url}/${id}`, headers });
    expect(detail.statusCode, detail.body).toBe(200);
    expect(detail.json().data).toMatchObject({ contentAssetId: id, assetKind, sourceKind, contentStatus: 'ready', content });
    return detail.json().data;
  };
  try {
    for (const { expectedKind, ...input } of writes) {
      const sourceId = 'https://example.invalid/source';
      const result = await app.inject({ method: 'POST', url, headers: { ...headers, 'x-idempotency-key': randomUUID() },
        payload: { ...input, sourceId, parts: { raw: 'Asset body' } } });
      expect(result.statusCode, result.body).toBe(200);
      await assertSaved(result.json().data.contentAssetId, expectedKind, {
        text: 'Asset body', format: 'markdown', resources: [], ...(expectedKind === 'creative' ? {} : { sourceUrl: sourceId }),
      }, input.sourceKind);
    }
    const unsafeLink = await app.inject({ method: 'POST', url, headers: { ...headers, 'x-idempotency-key': randomUUID() },
      payload: { sourceKind: 'home_upload', title: 'Legacy source', assetKind: 'link', sourceId: 'javascript:alert(1)', parts: { raw: 'Already saved' } } });
    expect(unsafeLink.statusCode, unsafeLink.body).toBe(200);
    const unsafeDetail = await assertSaved(unsafeLink.json().data.contentAssetId, 'link', { text: 'Already saved', format: 'markdown' });
    expect(unsafeDetail.content.sourceUrl ?? null).toBeNull();
    const legacyUrl = 'https://xhslink.com/a/19';
    const legacy = await app.inject({ method: 'POST', url, headers: { ...headers, 'x-idempotency-key': randomUUID() },
      payload: { sourceKind: 'home_upload', title: 'Legacy body link', assetKind: 'link', parts: { raw: `[打开链接](<${legacyUrl}>)\n\n想法` } } });
    expect(legacy.statusCode, legacy.body).toBe(200);
    const legacyId = legacy.json().data.contentAssetId;
    contentAssetIds.push(legacyId);
    const links = await app.inject({ url, headers, query: { assetKind: 'link' } });
    expect(links.statusCode, links.body).toBe(200);
    const linkItems = links.json().data.items;
    expect(linkItems).toHaveLength(4);
    const legacyItem = linkItems.find((item: { contentAssetId: string }) => item.contentAssetId === legacyId);
    expect(legacyItem).toMatchObject({ sourceRef: { id: legacyUrl }, iconUrl: expect.stringContaining('xiaohongshu.com/'), subtitle: null });
    const legacyDetail = await app.inject({ url: url + '/' + legacyId, headers });
    expect(legacyDetail.json().data).toMatchObject({ iconUrl: legacyItem.iconUrl, content: { sourceUrl: legacyUrl } });
    expect(linkItems.find((item: { contentAssetId: string }) => item.contentAssetId === unsafeDetail.contentAssetId).sourceRef).toBeNull();
    expect(linkItems.filter((item: { sourceRef: { id: string } | null }) => item.sourceRef?.id === 'https://example.invalid/source')).toHaveLength(2);
    const sourceUrl = 'https://example.invalid/original.pdf';
    const result = await app.inject({ method: 'POST', url: '/api/v1/content-asset-imports',
      headers: { ...headers, 'x-idempotency-key': randomUUID() },
      payload: { sourceKind: 'ai_chat', title: 'Imported document', mimeType: 'text/markdown', content: '# Document', sourceUrl } });
    expect(result.statusCode, result.body).toBe(200);
    const imported = result.json().data;
    await assertSaved(imported.contentAsset.contentAssetId, 'file', { text: '# Document', format: 'markdown', sourceUrl, resources: [] }, 'ai_chat');
    expect(imported).toMatchObject({ status: 'ready', contentAsset: { sourceRef: { kind: 'import', id: sourceUrl } } });
  } finally { await app.close(); }
});

it('edits raw and outline through one asset PATCH and preserves independent reads and insight writes', async () => {
  const f = await fixture(), app = await buildApiServer({ config });
  const url = '/api/v1/content-assets', headers = fixtureScopeHeaders(f.bearer);
  const writeHeaders = (etag: string) => ({ ...headers, 'if-match': etag, 'x-idempotency-key': randomUUID() });
  try {
    const created = await app.inject({ method: 'POST', url, headers: { ...headers, 'x-idempotency-key': randomUUID() },
      payload: { sourceKind: 'home_upload', title: '会议', parts: { raw: '原文', outline: '原纲要', germination: '原洞察' } } });
    expect(created.statusCode, created.body).toBe(200);
    const { contentAssetId, etag } = created.json().data;
    contentAssetIds.push(contentAssetId);
    const path = `${url}/${contentAssetId}`;
    const parts = { raw: '正文一', outline: '纲要一' };
    const request = { method: 'PATCH' as const, url: path, headers: writeHeaders(etag), payload: { parts } };
    const saved = await app.inject(request);
    expect(saved.statusCode, saved.body).toBe(200);
    const result = saved.json().data;
    expect(result.etag).not.toBe(etag);
    expect(result.parts).toMatchObject({ raw: {contentMarkdown: parts.raw}, outline: {contentMarkdown: parts.outline},
      germination: {contentMarkdown: '原洞察'} });
    expect((await app.inject(request)).json().data).toEqual(result);
    expect((await app.inject({...request, headers: writeHeaders(etag)})).statusCode).toBe(412);
    const edited = await app.inject({ method: 'PATCH', url: path, headers: writeHeaders(result.etag),
      payload: { parts: { outline: '' } } });
    expect(edited.statusCode, edited.body).toBe(200);
    expect(edited.json().data.parts.raw).toEqual(result.parts.raw);
    const insight = await app.inject({ method: 'PUT', url: path + '/parts/germination',
      headers: writeHeaders(edited.json().data.etag), payload: { contentMarkdown: '现洞察' } });
    expect(insight.statusCode, insight.body).toBe(200);
    for (const [part, contentMarkdown] of Object.entries({ raw: parts.raw, outline: '', germination: '现洞察' })) {
      const read = await app.inject({ url: `${path}/parts/${part}`, headers });
      expect(read.json().data).toMatchObject({contentMarkdown});
    }
  } finally { await app.close(); }
});

it('keeps content status server-owned and updates it when ordinary writes change the raw body', async () => {
  const f = await fixture(), app = await buildApiServer({ config });
  const url = '/api/v1/content-assets', headers = fixtureScopeHeaders(f.bearer);
  const writeHeaders = () => ({ ...headers, 'x-idempotency-key': randomUUID() });
  const draft = { sourceKind: 'home_upload', title: 'Editable asset', parts: { raw: '' } };
  const assertDetailStatus = async (id: string, contentStatus: string) => {
    const detail = await app.inject({ url: `${url}/${id}`, headers });
    expect(detail.statusCode, detail.body).toBe(200);
    expect(detail.json().data).toMatchObject({ contentAssetId: id, contentStatus });
  };
  try {
    const rejected = await app.inject({ method: 'POST', url, headers: writeHeaders(), payload: { ...draft, contentStatus: 'ready' } });
    expect(rejected.statusCode, rejected.body).toBe(400);
    const whitespace = await app.inject({ method: 'POST', url, headers: writeHeaders(),
      payload: { sourceKind: 'home_upload', title: 'Whitespace only', parts: { raw: ' \n\t ' } } });
    expect(whitespace.statusCode, whitespace.body).toBe(200);
    const whitespaceId = whitespace.json().data.contentAssetId as string;
    contentAssetIds.push(whitespaceId);
    await assertDetailStatus(whitespaceId, 'draft');

    const createRequest = { method: 'POST' as const, url, headers: writeHeaders(), payload: draft };
    const created = await app.inject(createRequest);
    expect(created.statusCode, created.body).toBe(200);
    const saved = created.json().data as { contentAssetId: string; etag: string };
    const { contentAssetId: id } = saved;
    contentAssetIds.push(id);
    expect(saved).not.toHaveProperty('contentStatus');
    await assertDetailStatus(id, 'draft');
    const assertListCount = async (wordCount: string) => {
      const list = await app.inject({ url, headers });
      expect(list.statusCode, list.body).toBe(200);
      expect(list.json().data.items).toContainEqual(expect.objectContaining({ contentAssetId: id, wordCount }));
    };
    await assertListCount('0');

    const editUrl = `${url}/${id}`;
    let etag = saved.etag;
    const editHeaders = () => ({ ...writeHeaders(), 'if-match': etag });
    const rejectedEdit = await app.inject({ method: 'PATCH', url: editUrl, headers: editHeaders(), payload: { contentStatus: 'failed' } });
    expect(rejectedEdit.statusCode, rejectedEdit.body).toBe(400);
    const body = await app.inject({ method: 'PATCH', url: editUrl, headers: editHeaders(), payload: { parts: { raw: '# Text' } } });
    expect(body.statusCode, body.body).toBe(200);
    expect(body.json().data).not.toHaveProperty('contentStatus');
    etag = body.json().data.etag;
    await assertDetailStatus(id, 'ready');
    await assertListCount('4');
    const replay = await app.inject(createRequest);
    expect(replay.statusCode, replay.body).toBe(200);
    expect(replay.json().data).toEqual(saved);

    for (const contentStatus of ['processing', 'failed']) {
      await root.query('UPDATE content_assets SET processing_status=$2 WHERE content_asset_id=$1', [id, contentStatus]);
      const renamed = await app.inject({ method: 'PATCH', url: editUrl, headers: editHeaders(), payload: { title: `Renamed ${contentStatus}` } });
      expect(renamed.statusCode, renamed.body).toBe(200);
      etag = renamed.json().data.etag;
      await assertDetailStatus(id, contentStatus);
    }
    const cleared = await app.inject({ method: 'PATCH', url: editUrl, headers: editHeaders(), payload: { parts: { raw: '' } } });
    expect(cleared.statusCode, cleared.body).toBe(200);
    await assertDetailStatus(id, 'draft');
    await assertListCount('0');
  } finally { await app.close(); }
});

it('serves 20 metadata summaries over HTTP while detail retains the complete latest Markdown', async () => {
  const f = await fixture(), other = await fixture(), ids = await seed(f, 21);
  const content = '# 标题\n\n**重点** [链接](https://example.invalid/private)\n\n' + '😀'.repeat(3000) + '\t👨‍👩‍👧‍👦 e\u0301';
  for (const [revision, body] of [[1, '旧正文不得出现在摘要中'], [2, content]] as const) {
    await root.query(`INSERT INTO content_asset_parts(part_revision_id,content_asset_id,part,revision,content_markdown,content_sha256)
      VALUES($1,$2,'raw',$3,$4,$5) ON CONFLICT(content_asset_id,part) DO UPDATE SET part_revision_id=EXCLUDED.part_revision_id,revision=EXCLUDED.revision,content_markdown=EXCLUDED.content_markdown,content_sha256=EXCLUDED.content_sha256`, [randomUUID(), ids[0], revision, body, createHash('sha256').update(body).digest('hex')]);
  }
  const labels = ['Alpha', 'Beta', 'Gamma', 'Omega'];
  for (const displayName of [...labels, 'Foreign']) {
    const tagId = randomUUID(), userId = displayName === 'Foreign' ? other.scope.userId : f.scope.userId;
    await root.query(`INSERT INTO asset_tags(tag_id,user_id,normalized_name,display_name,source)
      VALUES($1,$2,$3,$4,'manual')`, [tagId, userId, displayName.toLowerCase(), displayName]);
    await root.query("INSERT INTO content_asset_tags(content_asset_id,tag_id,source) VALUES($1,$2,'manual')", [ids[0], tagId]);
  }
  const app = await buildApiServer({ config });
  try {
    const url = `/api/v1/content-assets`, headers = fixtureScopeHeaders(f.bearer);
    const response = await app.inject({ method: 'GET', url, headers });
    expect(response.statusCode, response.body).toBe(200);
    const page = response.json().data;
    expect(page.items).toHaveLength(20);
    expect(page.items[0].tags.map((tag: {displayName: string}) => tag.displayName).sort()).toEqual(labels);
    expect(page.items[0].wordCount).toBe('3008');
    expect(page.items[1]).toMatchObject({ tags: [], wordCount: '0' });
    for (const item of page.items) {
      expect(item).not.toHaveProperty('parts');
      expect(item).not.toHaveProperty('resourceRefs');
      expect(typeof item.preview).toBe('string');
      expect(Array.from(item.preview).length).toBeLessThanOrEqual(200);
    }
    const preview: string = page.items[0].preview;
    expect(preview).toContain('标题'); expect(preview).toContain('重点'); expect(preview).toContain('链接');
    expect(preview).toContain('😀');
    expect(preview).not.toContain('#'); expect(preview).not.toContain('**');
    expect(preview).not.toContain('https://'); expect(preview).not.toContain('旧正文');
    expect(preview).not.toContain('\uFFFD');
    expect(Array.from(preview)).toHaveLength(200);
    const next = await app.inject({ method: 'GET', url: `${url}?cursor=${encodeURIComponent(page.nextCursor)}`, headers });
    expect(next.statusCode, next.body).toBe(200);
    expect(next.json().data.items).toHaveLength(1); expect(next.json().data.nextCursor).toBeNull();
    const detail = await app.inject({ method: 'GET', url: `${url}/${ids[0]}`, headers });
    expect(detail.statusCode, detail.body).toBe(200);
    const emptyHash = createHash('sha256').update('').digest('hex');
    expect(detail.json().data).toMatchObject({rawPartRevisionId:expect.any(String),content:{text:content}});
    expect(detail.json().data.parts).toEqual([
      {part:'raw',title:'内容'}, {part:'outline',title:'纲要'}, {part:'germination',title:'深度洞察'},
    ]);
    for (const part of ['outline','germination']) {
      const response = await app.inject({url:`${url}/${ids[0]}/parts/${part}`,headers});
      expect(response.statusCode,response.body).toBe(200);
      expect(response.json().data).toMatchObject({
        part, status:'idle', partRevisionId:`absent-${ids[0]}-${part}`, contentMarkdown:'', contentSha256:emptyHash,
      });
    }
  } finally { await app.close(); }
});

it('pages the authenticated account tag dictionary independently of asset membership', async () => {
  const owner = await fixture(), other = await fixture();
  const app = await buildApiServer({ config });
  const url = '/api/v1/asset-tags', headers = fixtureScopeHeaders(owner.bearer);
  try {
    expect((await app.inject({ url })).statusCode).toBe(401);
    expect((await app.inject({ url, headers, query: {userId: other.scope.userId} })).statusCode).toBe(400);
    expect((await app.inject({ url, headers })).json().data).toEqual({ items: [], nextCursor: null });
    const names = Array.from({length: 21}, (_, i) => 'tag-' + String(i).padStart(2, '0'));
    for (const [userId, labels] of [[owner.scope.userId, names], [other.scope.userId, ['tag-00', 'tag-foreign']]] as const) {
      await root.query(`INSERT INTO asset_tags(tag_id,user_id,normalized_name,display_name,source)
        SELECT gen_random_uuid(),$1,name,upper(name),'manual' FROM unnest($2::text[]) AS name`, [userId, labels]);
    }
    const page = await app.inject({ url, headers });
    expect(page.statusCode, page.body).toBe(200);
    expect(page.headers['cache-control']).toBe('no-store');
    expect(page.json().data.items).toEqual(names.slice(0, 20).map(normalizedName => ({
      tagId: expect.any(String), normalizedName, displayName: normalizedName.toUpperCase(),
    })));
    const last = await app.inject({ url, headers, query: {cursor: page.json().data.nextCursor} });
    expect(last.json().data).toEqual({items: [{tagId: expect.any(String), normalizedName: 'tag-20', displayName: 'TAG-20'}], nextCursor: null});
  } finally { await app.close(); }
});

it('updates published filter icons without rebuilding personal pages, including empty pages', async () => {
  const f = await fixture();
  const app = await buildApiServer({config});
  const get = async () => {
    const response = await app.inject({url: '/api/v1/content-assets', headers: fixtureScopeHeaders(f.bearer)});
    expect(response.statusCode, response.body).toBe(200);
    const data = response.json().data;
    expect(data.items).toEqual([]);
    return {
      types: data.assetKinds.map((item: {icon_url: string}) => item.icon_url),
      sources: data.sourceKinds.map((item: {icon_url: string}) => item.icon_url),
    };
  };
  const image = 'https://assets.test/image.png', chat = 'https://assets.test/chat.png';
  const home = 'https://assets.test/home.png', card = 'https://assets.test/recorder.png';
  const keys = ['home_asset_filter', 'asset_source_filter'];
  const pages = vi.spyOn(assetList, 'listContentAssetPage');
  try {
    await root.query(`INSERT INTO app_configs(key,value,published) VALUES ($1,$2,true),($3,$4,true)`, [
      keys[0], JSON.stringify([null, {kind: 'audio', icon_url: 12}, {kind: 'image', icon_url: image}]),
      keys[1], JSON.stringify([{kind: 'recorder_card', icon_url: card}, {kind: 'home', icon_url: home},
        {kind: 'chat', icon_url: chat}, {kind: 'ai_chat', icon_url: chat}, {kind: 'free_create'}]),
    ]);
    expect(await get()).toEqual({types: [image, '', '', '', ''], sources: ['', '', chat, '', '', card]});
    await root.query("UPDATE app_configs SET published=false WHERE key=$1", [keys[0]]);
    await root.query("UPDATE app_configs SET value=$2 WHERE key=$1", [keys[1], JSON.stringify([{kind: 'home_upload', icon_url: home}])]);
    expect(await get()).toEqual({types: ['', '', '', '', ''], sources: [home, '', '', '', '', '']});
    await root.query("UPDATE app_configs SET access_scope='authenticated' WHERE key=$1", [keys[1]]);
    expect((await get()).sources).toEqual(['', '', '', '', '', '']);
    expect(pages).toHaveBeenCalledTimes(1);
  } finally {
    pages.mockRestore();
    await app.close();
    await root.query('DELETE FROM app_configs WHERE key=ANY($1::text[])', [keys]);
  }
});

it('pairs types with sources before pagination and binds cursors to whole pairs', async () => {
  const f = await fixture(), ids = await seed(f, 24);
  const images = ids.slice(0, 20), chatFile = ids[20]!, uploaded = ids[21]!, note = ids[22]!;
  await root.query("UPDATE content_assets SET asset_kind='image',source_kind='home_upload' WHERE content_asset_id=ANY($1::uuid[])", [images]);
  await root.query(`UPDATE content_assets SET asset_kind=CASE WHEN content_asset_id=$2::uuid THEN 'creative' ELSE 'file' END,
    source_kind=CASE content_asset_id WHEN $1::uuid THEN 'ai_chat' WHEN $2::uuid THEN 'free_create' ELSE 'home_upload' END
    WHERE content_asset_id=ANY($3::uuid[])`, [chatFile, note, [chatFile, note, uploaded]]);
  const app = await buildApiServer({config});
  const get = (query: Record<string, string | string[]>) => app.inject({
    url: '/api/v1/content-assets', headers: fixtureScopeHeaders(f.bearer), query,
  });
  const resultIds = (data: {items: {contentAssetId: string}[]}) => data.items.map(item => item.contentAssetId).sort();
  try {
    const first = await get({assetKind: ['image', 'file'], sourceKind: ['home_upload', 'ai_chat']});
    expect(first.statusCode, first.body).toBe(200);
    const page = first.json().data, cursor = page.nextCursor;
    expect(page.items).toHaveLength(20);
    expect(cursor).toBeTypeOf('string');
    const last = await get({cursor, assetKind: ['file', 'image', 'file'], sourceKind: ['ai_chat', 'home_upload', 'ai_chat']});
    expect(last.statusCode, last.body).toBe(200);
    expect(last.json().data.nextCursor).toBeNull();
    expect([...resultIds(page), ...resultIds(last.json().data)].sort()).toEqual([...images, chatFile].sort());
    const invalidCursors: Record<string, string | string[]>[] = [
      {cursor, assetKind: ['image', 'file'], sourceKind: ['ai_chat', 'home_upload']},
      {cursor, sourceKind: ['home_upload', 'ai_chat']},
      {cursor, assetKind: ['image', 'file']},
    ];
    for (const query of invalidCursors) {
      const invalid = await get(query);
      expect(invalid.statusCode).toBe(400);
      expect(invalid.json().error.code).toBe('CONTENT_ASSET_CURSOR_INVALID');
    }
    expect(resultIds((await get({sourceKind: 'ai_chat'})).json().data)).toEqual([chatFile]);
    expect(resultIds((await get({sourceKind: ['ai_chat', 'free_create']})).json().data)).toEqual([chatFile, note].sort());
    expect(resultIds((await get({assetKind: 'file', sourceKind: 'home_upload'})).json().data)).toEqual([uploaded]);
    expect(resultIds((await get({assetKind: ['file', 'file'], sourceKind: ['home_upload', 'ai_chat']})).json().data))
      .toEqual([uploaded, chatFile].sort());
    const cards = await get({contentAssetId: [uploaded, chatFile, note], assetKind: 'file', sourceKind: 'ai_chat'});
    expect(cards.statusCode, cards.body).toBe(200);
    expect(resultIds(cards.json().data)).toEqual([chatFile]);
    expect(cards.json().data.nextCursor).toBeNull();
    await root.query("UPDATE content_assets SET title='filter needle' WHERE content_asset_id=ANY($1::uuid[])", [[uploaded, chatFile]]);
    for (const field of ['name','keyword']) {
      const found = await get({[field]: 'needle', sourceKind: 'ai_chat'});
      expect(resultIds(found.json().data)).toEqual([chatFile]);
    }
    const groups: {kind: string[]; source: string}[] = page.sourceKinds;
    const options = groups.flatMap(group => group.kind.map(kind => ({ kind, source: group.source })));
    expect(options).toHaveLength(12);
    const all = await get({assetKind: options.map(o => o.kind), sourceKind: options.map(o => o.source)});
    expect(all.statusCode, all.body).toBe(200);
    const invalidFilters: Record<string, string | string[]>[] = [
      {sourceKind: 'unknown'}, {sourceKind: ''}, {sourceKind: Array<string>(13).fill('home_upload')},
      {assetKind: 'file', sourceKind: ['home_upload', 'ai_chat']},
      {assetKind: ['image', 'file'], sourceKind: 'home_upload'},
    ];
    for (const query of invalidFilters) {
      const invalid = await get(query);
      expect(invalid.statusCode).toBe(400);
      expect(invalid.json().error.code).toBe('BAD_REQUEST');
    }
  } finally { await app.close(); }
});

it('reuses filtered cursor pages across API instances and reads current task status on a hit', async () => {
  const owner = await fixture(), ids = await seed(owner, 43);
  await root.query("UPDATE content_assets SET asset_kind='image', source_kind='home_upload' WHERE user_id=$1", [owner.scope.userId]);
  const first = await buildApiServer({config}), second = await buildApiServer({config});
  const reads = vi.spyOn(assetList, 'listContentAssetPage');
  const get = (app: typeof first, cursor?: string, reverse = false) => app.inject({
    url: '/api/v1/content-assets', headers: fixtureScopeHeaders(owner.bearer), query: {
      assetKind: reverse ? ['file','image'] : ['image','file'],
      sourceKind: reverse ? ['ai_chat','home_upload'] : ['home_upload','ai_chat'], ...(cursor && {cursor}),
    },
  });
  try {
    const initial = await get(first);
    expect(initial.statusCode, initial.body).toBe(200);
    const cursor = initial.json().data.nextCursor;
    expect(cursor).toEqual(expect.any(String));
    const next = await get(first, cursor);
    expect(next.json().data.items.map((row: {contentAssetId: string}) => row.contentAssetId)).toEqual(ids.slice(20,40));
    expect(reads).toHaveBeenCalledTimes(2);
    await root.query("UPDATE content_assets SET processing_status='failed' WHERE content_asset_id=$1", [ids[20]]);
    const hit = await get(second, cursor, true);
    expect(hit.json().data.items[0]).toMatchObject({contentAssetId:ids[20], contentStatus:'failed'});
    expect(hit.json().data.nextCursor).toBe(next.json().data.nextCursor);
    expect(reads).toHaveBeenCalledTimes(2);
  } finally { reads.mockRestore(); await Promise.all([first.close(),second.close()]); }
});

it('reuses saved parts and both tag reads and rejects obsolete cache entries after edits', async () => {
  const f = await fixture(), other = await fixture();
  const created = await contentAssets.createContentAsset(f.scope, {
    title:'Saved detail', sourceKind:'home_upload', parts:{raw:'raw before',outline:'outline before',germination:'insight before'},
  }, randomUUID());
  const id=created.contentAssetId, path='/api/v1/content-assets/'+id;
  contentAssetIds.push(id);
  const app=await buildApiServer({config});
  const redis=new Redis(config.redisCacheUrl);
  const prefix=releaseCachePrefix(config)+':asset-reads:v1:'+f.scope.userId+':';
  await app.ready();
  const query=vi.spyOn(pg.Client.prototype,'query');
  const count=(needle: string) => query.mock.calls.filter(([sql])=>typeof sql==='string' && sql.includes(needle)).length;
  const get=async (url: string) => {
    const result=await app.inject({url,headers:fixtureScopeHeaders(f.bearer)});
    expect(result.statusCode,result.body).toBe(200);
    return result.json().data;
  };
  try {
    for (const part of ['outline','germination']) {
      const before=count('FROM content_asset_read_parts WHERE content_asset_id=$1 AND part=ANY');
      expect((await get(path+'/parts/'+part)).contentMarkdown).toBe((part==='outline'?'outline':'insight')+' before');
      expect((await get(path+'/parts/'+part)).status).toBe('ready');
      expect(count('FROM content_asset_read_parts WHERE content_asset_id=$1 AND part=ANY')).toBe(before+1);
    }
    const cachedTags=await get(path+'/tags');
    const memberReads=count('SELECT t.tag_id,t.display_name,t.normalized_name,membership.source');
    expect(await get(path+'/tags')).toEqual(cachedTags);
    expect(count('SELECT t.tag_id,t.display_name,t.normalized_name,membership.source')).toBe(memberReads);
    expect((await get('/api/v1/asset-tags')).items).toEqual([]);
    const dictionaryReads=count('FROM asset_tags WHERE user_id = $1 AND normalized_name > $2');
    expect((await get('/api/v1/asset-tags')).items).toEqual([]);
    expect(count('FROM asset_tags WHERE user_id = $1 AND normalized_name > $2')).toBe(dictionaryReads);

    expect(await redis.keys(prefix+'asset-tags:*')).toHaveLength(1);
    expect(await redis.keys(prefix+'tag-page:*')).toHaveLength(1);
    await contentAssets.replaceContentAssetTags(f.scope,id,['会议'],cachedTags.tagEtag,randomUUID());
    await vi.waitFor(async () => {
      expect(await redis.keys(prefix+'asset-tags:*')).toEqual([]);
      expect(await redis.keys(prefix+'tag-page:*')).toEqual([]);
    });
    expect((await get(path+'/tags')).tags.map((item: {displayName:string})=>item.displayName)).toEqual(['会议']);
    expect((await get('/api/v1/asset-tags')).items.map((item: {displayName:string})=>item.displayName)).toEqual(['会议']);

    await contentAssets.updateContentAsset(f.scope,id,{parts:{outline:'new outline',germination:'new insight'}},created.etag,randomUUID());
    expect((await get(path+'/parts/outline')).contentMarkdown).toBe('new outline');
    expect((await get(path+'/parts/germination')).contentMarkdown).toBe('new insight');
    expect((await get(path)).content.text).toBe('raw before');
    const partReads=count('FROM content_asset_read_parts WHERE content_asset_id=$1 AND part=ANY');
    expect((await get(path)).content.text).toBe('raw before');
    expect(count('FROM content_asset_read_parts WHERE content_asset_id=$1 AND part=ANY')).toBe(partReads);

    expect((await app.inject({url:path+'/parts/outline',headers:fixtureScopeHeaders(other.bearer)})).statusCode).toBe(404);
    await root.query('UPDATE user_sessions SET revoked_at=now() WHERE id=$1',[f.scope.sessionId]);
    expect((await app.inject({url:path+'/tags',headers:fixtureScopeHeaders(f.bearer)})).statusCode).toBe(401);
  } finally { query.mockRestore(); redis.disconnect(); await app.close(); }
});
