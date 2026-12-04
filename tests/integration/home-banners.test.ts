import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import OSS from 'ali-oss';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { buildAdminServer } from '../../src/apps/admin.js';
import { buildApiServer } from '../../src/apps/api-server.js';
import { migrate } from '../../src/db/migrate.js';
import { hashPassword } from '../../src/modules/identity/crypto.js';
import type { BannerInput } from '../../src/modules/home-banners/model.js';
import { poolFor } from '../../src/plugins/dependencies.js';
import { loadTestConfig } from '../sms-fixture.js';
import { mockOssUploadConfig } from '../support/oss-upload.js';
import { fixtureScopeHeaders, insertFixtureSession, insertFixtureUser, testJwtEnv } from './jwt-fixture.js';

const migrationUrl = process.env.TEST_DATABASE_MIGRATION_URL;
if (!migrationUrl || !/^\/huahuo_test_[a-z0-9_]+$/.test(new URL(migrationUrl).pathname)) {
  throw new Error('ISOLATED_TEST_DATABASE_REQUIRED');
}
const migrator = loadTestConfig('migrate', { ...process.env, DATABASE_URL: migrationUrl });
const root = poolFor(migrator);
const adminId = randomUUID(), userId = randomUUID();
const first = randomUUID(), second = randomUUID();
const uploadedId = randomUUID();
const deletionId = randomUUID(), draftDeletionId = randomUUID(), competingId = randomUUID();
const origin = 'http://admin.test';
const listPath = '/api/v1/home/banners', adminPath = '/admin/api/v1/home-banners';
const card = { title: '写一段独白', img_url: 'https://cdn.example.com/dubai.jpg',
  type: 'scheme' as const, url: 'huahuoai://dubai?title=123&subtitle=456' };
const h5 = { title: '活动介绍', img_url: 'https://cdn.example.com/event.jpg', type: 'h5' as const, url: 'https://example.com/event' };
let api: Awaited<ReturnType<typeof buildApiServer>>, admin: Awaited<ReturnType<typeof buildAdminServer>>;
let headers: Record<string, string>, auth: Record<string, string>;

beforeAll(async () => {
  await migrate(migrator);
  const env = { ...process.env, ...testJwtEnv, LOG_LEVEL: 'silent', APP_TOKEN_SECRET: 'app-test-'.repeat(8),
    ADMIN_SESSION_SECRET: 'admin-test-'.repeat(8), APP_PUBLIC_BASE_URL: 'http://api.test', ADMIN_PUBLIC_BASE_URL: origin };
  api = await buildApiServer({ config: mockOssUploadConfig(loadTestConfig('api-server', { ...env, DATABASE_URL: process.env.TEST_DATABASE_API_URL })) });
  admin = await buildAdminServer({ config: mockOssUploadConfig(loadTestConfig('admin', { ...env, DATABASE_URL: process.env.TEST_DATABASE_ADMIN_URL })) });
  headers = fixtureScopeHeaders(await insertFixtureSession(root, await insertFixtureUser(root, userId)));
  const username = 'banner-' + adminId, password = 'isolated-banner-operator';
  await root.query("INSERT INTO admin_users(id,username,password_hash,role) VALUES($1,$2,$3,'operator')",
    [adminId, username, await hashPassword(password)]);
  const login = await admin.inject({ method: 'POST', url: '/admin/api/v1/login', headers: { origin }, payload: { username, password } });
  expect(login.statusCode).toBe(200);
  auth = { origin, cookie: String(login.headers['set-cookie']).split(';')[0]!, 'x-csrf-token': login.json().data.csrfToken };
}, 20_000);

afterAll(async () => {
  try {
    await Promise.all([api?.close(), admin?.close()]);
    await root.query('DELETE FROM home_banners WHERE id = ANY($1::uuid[])', [[first, second, uploadedId, deletionId, draftDeletionId, competingId]]);
    await root.query('DELETE FROM admin_sessions WHERE admin_id=$1', [adminId]);
    await root.query('DELETE FROM admin_audit_events WHERE admin_id=$1', [adminId]);
    await root.query('DELETE FROM admin_users WHERE id=$1', [adminId]);
    await root.query('DELETE FROM user_sessions WHERE user_id=$1', [userId]);
    await root.query('DELETE FROM users WHERE id=$1', [userId]);
  } finally { await root.end(); }
});

const save = (id: string, input: BannerInput, guard = auth) =>
  admin.inject({ method: 'PUT', url: adminPath + '/' + id, headers: guard, payload: input });
const remove = (id: string, revision: number, guard = auth) =>
  admin.inject({ method: 'DELETE', url: adminPath + '/' + id, headers: guard, payload: { revision } });
async function published() {
  const response = await api.inject({ url: listPath, headers });
  expect(response.statusCode).toBe(200);
  expect(response.headers['cache-control']).toBe('no-store');
  return response.json().data.items;
}

it('shows only published fields in order across admin edits, image replacement and withdrawal', async () => {
  expect(await published()).toEqual([]);
  const draft = { ...card, revision: 0, enabled: false, sortOrder: 20 };
  expect((await save(first, draft)).json().data).toEqual({ ...draft, id: first, revision: 1 });
  expect(await published()).toEqual([]);
  expect((await save(second, { ...h5, revision: 0, enabled: true, sortOrder: 10 })).statusCode).toBe(200);
  expect((await save(first, { ...draft, enabled: true, revision: 1 })).statusCode).toBe(200);
  expect(await published()).toEqual([h5, card]);
  const changed = { ...card, img_url: 'https://cdn.example.com/new.jpg' };
  const edit = { ...changed, revision: 2, enabled: true, sortOrder: 5 };
  const concurrent = await Promise.all([save(first, edit), save(first, edit)]);
  expect(concurrent.map(result => result.statusCode).sort()).toEqual([200, 409]);
  expect(await published()).toEqual([changed, h5]);
  expect((await save(first, { ...edit, revision: 3, enabled: false })).statusCode).toBe(200);
  expect(await published()).toEqual([h5]);
  const list = await admin.inject({ url: adminPath, headers: auth });
  expect(list.json().data.items.map((row: { id: string }) => row.id)).toEqual([first, second]);
  expect((await root.query('SELECT count(*)::int AS n FROM admin_audit_events WHERE admin_id=$1', [adminId])
  ).rows[0].n).toBeGreaterThanOrEqual(5);
});

it('requires trusted App identity, a valid admin session and CSRF, and rejects invalid image and destination URLs', async () => {
  expect((await api.inject(listPath)).statusCode).toBe(401);
  expect((await api.inject({ url: listPath, headers: { ...headers, 'x-huahuo-session-id': randomUUID() } })).statusCode).toBe(401);
  expect((await api.inject(adminPath)).statusCode).toBe(404);
  expect((await admin.inject(adminPath)).statusCode).toBe(401);
  const input = { ...card, revision: 0, enabled: true, sortOrder: 0 };
  expect((await save(randomUUID(), input, { ...auth, 'x-csrf-token': '' })).statusCode).toBe(403);
  expect((await save(randomUUID(), input, { ...auth, origin: 'http://wrong.test' })).statusCode).toBe(403);
  for (const patch of [{ type: 'h5' as const }, { img_url: 'http://example.com/img' }, { url: h5.url },
    { url: 'huahuoai://dubai?x=1&x=2' }, { url: 'huahuoai://dubai?x=%' }, { type: 'h5' as const, url: 'https://' }]) {
    expect((await save(randomUUID(), { ...input, ...patch })).statusCode).toBe(400);
  }
});

it('deletes published and draft banners with version checks, and audits concurrent retries only once', async () => {
  const draft = { ...h5, title: '待删除的轮播图', enabled: false, sortOrder: 5, revision: 0 };
  expect((await save(deletionId, draft)).statusCode).toBe(200);
  expect((await save(deletionId, { ...draft, enabled: true, revision: 1 })).statusCode).toBe(200);

  expect((await remove(deletionId, 2, {})).statusCode).toBe(401);
  expect((await remove(deletionId, 2, { ...auth, 'x-csrf-token': 'wrong' })).statusCode).toBe(403);
  expect((await remove(deletionId, 2, { ...auth, origin: 'http://wrong.test' })).statusCode).toBe(403);
  expect((await remove(deletionId, 0)).statusCode).toBe(400);
  const missing = await remove(randomUUID(), 1);
  expect(missing.statusCode).toBe(404);
  expect(missing.json().error.code).toBe('HOME_BANNER_NOT_FOUND');
  const stale = await remove(deletionId, 1);
  expect(stale.statusCode).toBe(409);
  expect(stale.json().error.code).toBe('HOME_BANNER_REVISION_CONFLICT');
  expect(await published()).toContainEqual({ ...h5, title: draft.title });

  for (const result of await Promise.all([remove(deletionId, 2), remove(deletionId, 2)])) {
    expect(result.statusCode, result.body).toBe(200);
    expect(result.json().data).toEqual({ deleted: true });
  }
  expect((await remove(deletionId, 1)).statusCode).toBe(409);
  expect((await save(deletionId, draft)).statusCode).toBe(409);
  expect((await save(deletionId, { ...draft, enabled: true, revision: 3 })).statusCode).toBe(409);
  expect((await save(draftDeletionId, draft)).statusCode).toBe(200);
  expect((await remove(draftDeletionId, 1)).statusCode).toBe(200);

  const list = await admin.inject({ url: adminPath, headers: auth });
  const ids = list.json().data.items.map((row: { id: string }) => row.id);
  expect(ids).not.toContain(deletionId);
  expect(ids).not.toContain(draftDeletionId);
  expect(await published()).not.toContainEqual({ ...h5, title: draft.title });
  const events = await root.query('SELECT target_id, reason FROM admin_audit_events WHERE admin_id=$1 AND action=$2',
    [adminId, 'home_banner.delete']);
  expect(events.rows).toHaveLength(2);
  expect(events.rows.find(row => row.target_id === deletionId)?.reason).toBe(JSON.stringify({ revision: 3 }));
  const row = await root.query('SELECT img_url, enabled, deleted_at FROM home_banners WHERE id=$1', [deletionId]);
  expect(row.rows[0]).toMatchObject({ img_url: draft.img_url, enabled: false, deleted_at: expect.any(Date) });
});

it('stores selected image bytes with OSS and signs published URLs; failed and stale edits preserve the previous image', async () => {
  const bytes = await readFile(new URL('../fixtures/home-banners/1400x520.png', import.meta.url));
  const imageBase64 = bytes.toString('base64');
  const key = `uploads/home-banners/${uploadedId}/${createHash('sha256').update(bytes).digest('hex')}.png`;
  const put = vi.spyOn(OSS.prototype, 'put').mockImplementation(async (...args: unknown[]) => {
    expect(args[0]).toBe(key);
    expect(args[2]).toEqual({ mime: 'image/png' });
    expect(await readFile(args[1] as string)).toEqual(bytes);
    return { etag: 'fixture' };
  });
  const input = { title: '选取本地照片', type: 'h5', url: h5.url, sortOrder: 1, revision: 0, enabled: true, imageBase64 };
  const submit = (patch: Record<string, unknown> = {}, guard = auth) => admin.inject({
    method: 'PUT', url: adminPath + '/' + uploadedId, headers: guard, payload: { ...input, ...patch },
  });
  try {
    expect((await submit({}, { ...auth, 'x-csrf-token': 'invalid' })).statusCode).toBe(403);
    expect((await submit({ imageBase64: Buffer.from('<svg/>').toString('base64') })).statusCode).toBe(400);
    const wrongSize = await readFile(new URL('../fixtures/home-banners/350x130.png', import.meta.url), 'base64');
    const rejected = await submit({ imageBase64: wrongSize });
    expect(rejected.statusCode).toBe(400);
    expect(rejected.json().error.code).toBe('HOME_BANNER_IMAGE_DIMENSIONS_INVALID');
    expect((await submit({ img_url: card.img_url })).statusCode).toBe(400);
    expect(put).not.toHaveBeenCalled();
    const created = await submit();
    expect(created.statusCode, created.body).toBe(200);
    const unsigned = 'https://fixture-assets.oss-cn-beijing.aliyuncs.com/' + key;
    expect(created.json().data.img_url).toBe(unsigned);
    expect((await root.query('SELECT img_url FROM home_banners WHERE id=$1', [uploadedId])).rows[0]?.img_url).toBe(unsigned);
    expect((await submit()).statusCode).toBe(409);
    expect(put).toHaveBeenCalledTimes(1);
    const item = (await published()).find((row: { title: string }) => row.title === input.title);
    expect(item).toEqual({ title: input.title, url: h5.url, type: 'h5', img_url: expect.any(String) });
    const signed = new URL(item.img_url);
    expect(signed.origin + signed.pathname).toBe(unsigned);
    expect(signed.searchParams.get('x-oss-expires')).toBe('3600');
    expect(signed.searchParams.get('x-oss-signature')).toBeTruthy();
    const list = (await admin.inject({ url: adminPath, headers: auth })).json().data.items;
    expect(list.find((row: { id: string }) => row.id === uploadedId)).toMatchObject({
      img_url: unsigned, previewUrl: expect.stringContaining('x-oss-signature='),
    });
    put.mockRejectedValueOnce(new Error('network-error'));
    expect((await submit({ revision: 1, enabled: false })).json().error.code).toBe('HOME_BANNER_IMAGE_UPLOAD_FAILED');
    expect((await root.query('SELECT revision, enabled, img_url FROM home_banners WHERE id=$1', [uploadedId])).rows[0])
      .toEqual({ revision: 1, enabled: true, img_url: unsigned });
    const deleteObject = vi.spyOn(OSS.prototype, 'delete').mockRejectedValue(new Error('unexpected OSS deletion'));
    try {
      expect((await remove(uploadedId, 1)).statusCode).toBe(200);
      expect(deleteObject).not.toHaveBeenCalled();
    } finally { deleteObject.mockRestore(); }
  } finally { put.mockRestore(); }
});

it('only accepts one of a simultaneous edit and delete at the same revision', async () => {
  const input = { ...card, revision: 0, title: '并发编辑和删除', enabled: true, sortOrder: 1 };
  expect((await save(competingId, input)).statusCode).toBe(200);
  const [edit, deletion] = await Promise.all([
    save(competingId, { ...input, title: '更新后的标题', revision: 1 }), remove(competingId, 1),
  ]);
  expect([edit.statusCode, deletion.statusCode].sort()).toEqual([200, 409]);
  const list = await admin.inject({ url: adminPath, headers: auth });
  const item = list.json().data.items.find((row: { id: string }) => row.id === competingId);
  if (edit.statusCode === 200) expect(item).toMatchObject({ title: '更新后的标题', revision: 2 });
  else expect(item).toBeUndefined();
});
