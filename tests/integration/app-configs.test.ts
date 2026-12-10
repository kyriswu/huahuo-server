import { randomUUID } from 'node:crypto';
import OSS from 'ali-oss';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { buildAdminServer } from '../../src/apps/admin.js';
import { buildApiServer } from '../../src/apps/api-server.js';
import { migrate } from '../../src/db/migrate.js';
import { hashPassword } from '../../src/modules/identity/crypto.js';
import { poolFor } from '../../src/plugins/dependencies.js';
import { loadTestConfig } from '../sms-fixture.js';
import { testJwtEnv } from './jwt-fixture.js';

const databaseUrl = process.env.TEST_DATABASE_MIGRATION_URL;
if (!databaseUrl || !/^\/huahuo_test_[a-z0-9_]+$/.test(new URL(databaseUrl).pathname)) {
  throw new Error('ISOLATED_TEST_DATABASE_REQUIRED');
}
const migrator = loadTestConfig('migrate', { ...process.env, DATABASE_URL: databaseUrl });
const pool = poolFor(migrator);
const adminId = randomUUID();
const origin = 'http://admin.test';
const appPath = '/api/v1/public/app-config', adminPath = '/admin/api/v1/app-configs';
const testKeys = new Set<string>();
let api: Awaited<ReturnType<typeof buildApiServer>>;
let admin: Awaited<ReturnType<typeof buildAdminServer>>;
let auth: Record<string, string>;

beforeAll(async () => {
  await migrate(migrator);
  const env = { ...process.env, ...testJwtEnv, LOG_LEVEL: 'silent',
    APP_TOKEN_SECRET: 'app-test-'.repeat(8), ADMIN_SESSION_SECRET: 'admin-test-'.repeat(8),
    APP_PUBLIC_BASE_URL: 'http://api.test', ADMIN_PUBLIC_BASE_URL: origin, STORAGE_DRIVER: 'aliyun-oss',
    STORAGE_ALIYUN_OSS_BUCKET: 'fixture-app-configs', STORAGE_ALIYUN_OSS_KEY_PREFIX: 'huahuo',
    STORAGE_ALIYUN_OSS_ENDPOINT: 'https://oss-cn-beijing.aliyuncs.com',
    ALIYUN_RAM_ACCESS_KEY_ID: 'fixture-id', ALIYUN_RAM_ACCESS_KEY_SECRET: 'fixture-secret',
  };
  api = await buildApiServer({ config: loadTestConfig('api-server', { ...env, DATABASE_URL: process.env.TEST_DATABASE_API_URL }) });
  admin = await buildAdminServer({ config: loadTestConfig('admin', { ...env, DATABASE_URL: process.env.TEST_DATABASE_ADMIN_URL }) });
  const username = 'app-config-' + adminId, password = 'isolated-config-operator';
  await pool.query("INSERT INTO admin_users(id,username,password_hash,role) VALUES($1,$2,$3,'operator')",
    [adminId, username, await hashPassword(password)]);
  const login = await admin.inject({ method: 'POST', url: '/admin/api/v1/login', headers: { origin }, payload: { username, password } });
  expect(login.statusCode, login.body).toBe(200);
  auth = { origin, cookie: String(login.headers['set-cookie']).split(';')[0]!, 'x-csrf-token': login.json().data.csrfToken };
}, 20_000);

afterAll(async () => {
  try {
    await Promise.all([api?.close(), admin?.close()]);
    await pool.query('DELETE FROM admin_sessions WHERE admin_id=$1', [adminId]);
    await pool.query('DELETE FROM admin_audit_events WHERE admin_id=$1', [adminId]);
    await pool.query('DELETE FROM admin_users WHERE id=$1', [adminId]);
  } finally { await pool.end(); }
});

afterEach(async () => {
  vi.restoreAllMocks();
  await pool.query('DELETE FROM app_configs WHERE key = ANY($1::text[])', [[...testKeys]]);
  testKeys.clear();
});

it('uploads to a private bucket and redirects anonymously only to the file selected by the current config', async () => {
  const key = 'downloadGuide';
  testKeys.add(key);
  const put = vi.spyOn(OSS.prototype, 'put').mockResolvedValue({} as Awaited<ReturnType<InstanceType<typeof OSS>['put']>>);
  const bytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
  const file = { expectedRevision: 0, filename: '使用说明.svg', fileBase64: bytes.toString('base64') };
  const submit = (payload: object, headers: Record<string, string> = auth) => admin.inject({
    method: 'PUT', url: adminPath + '/' + key + '/file', payload, headers,
  });
  expect((await submit(file, {})).statusCode).toBe(401);
  expect((await submit(file, { ...auth, 'x-csrf-token': 'invalid' })).statusCode).toBe(403);
  expect((await submit({ ...file, fileBase64: '!!!' })).statusCode).toBe(400);
  expect(put).not.toHaveBeenCalled();

  const response = await submit(file);
  expect(response.statusCode, response.body).toBe(200);
  const object = expect.stringMatching(/^huahuo\/app-configs\/downloadGuide\/[a-f0-9-]+\.svg$/u);
  expect(put).toHaveBeenCalledExactlyOnceWith(object, bytes, expect.objectContaining({
    mime: 'application/octet-stream',
    headers: { 'Content-Disposition': "attachment; filename*=UTF-8''%E4%BD%BF%E7%94%A8%E8%AF%B4%E6%98%8E.svg" },
  }));
  const objectKey = String(put.mock.calls[0]![0]);
  const name = objectKey.split('/').at(-1)!;
  const route = appPath + '/files/' + key + '/' + name;
  const first = 'http://api.test' + route;
  expect(response.json().data).toMatchObject({ key, value: first, revision: 1 });
  expect((await api.inject(appPath)).json().data).toEqual({ [key]: first });
  const redirect = await api.inject(route);
  expect(redirect.statusCode, redirect.body).toBe(302);
  expect(redirect.headers['cache-control']).toBe('no-store');
  const target = new URL(redirect.headers.location!);
  expect(target.origin).toBe('https://fixture-app-configs.oss-cn-beijing.aliyuncs.com');
  expect(target.pathname).toBe('/' + objectKey);
  expect(target.searchParams.get('x-oss-expires')).toBe('300');
  expect(target.searchParams.has('x-oss-signature')).toBe(true);
  expect((await api.inject(route.replace(key, 'otherKey'))).statusCode).toBe(404);
  expect((await api.inject(route.replace(name, randomUUID()))).statusCode).toBe(404);
  expect((await submit(file)).statusCode).toBe(409);
  expect(put).toHaveBeenCalledTimes(1);

  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
  const replacement = { ...file, expectedRevision: 1, filename: 'guide.png', fileBase64: png };
  put.mockRejectedValueOnce(new Error('OSS_FAILURE'));
  expect((await submit(replacement)).statusCode).toBe(502);
  expect((await api.inject(appPath)).json().data).toEqual({ [key]: first });
  const replaced = await submit(replacement);
  expect(replaced.statusCode, replaced.body).toBe(200);
  expect(put).toHaveBeenLastCalledWith(expect.stringMatching(/\.png$/u), Buffer.from(png, 'base64'), expect.objectContaining({
    mime: 'image/png', headers: { 'Content-Disposition': "inline; filename*=UTF-8''guide.png" },
  }));
  expect((await api.inject(route)).statusCode).toBe(404);
  const latestRoute = new URL(replaced.json().data.value).pathname;
  expect((await api.inject(latestRoute)).statusCode).toBe(302);
  const removed = await admin.inject({
    method: 'DELETE', url: adminPath + '/' + key, headers: auth, payload: { expectedRevision: 2 },
  });
  expect(removed.statusCode, removed.body).toBe(200);
  expect((await api.inject(latestRoute)).statusCode).toBe(404);
});

it('resolves file links in published JSON values regardless of field name, nesting, or saved origin', async () => {
  const key = 'firmwarePackage';
  const name = randomUUID() + '.bin';
  const route = `${appPath}/files/${key}/${name}`;
  const download = 'https://previous-api.test' + route;
  const manifest = { version: '1.2.3', packageFiles: [{ firmwareUrl: download }], update_content: 'Firmware update' };

  expect((await save(key, manifest)).statusCode).toBe(200);
  expect((await api.inject(appPath)).json().data).toMatchObject({ [key]: manifest });
  const response = await api.inject(route);
  expect(response.statusCode, response.body).toBe(302);
  expect(new URL(response.headers.location!).pathname).toBe(`/huahuo/app-configs/${key}/${name}`);

  const otherKey = 'otherFirmwarePackage';
  expect((await save(otherKey, { download })).statusCode).toBe(200);
  expect((await api.inject(route.replace(key, otherKey))).statusCode).toBe(404);
  expect((await save(key, { notes: `Previous release: ${download}`, [download]: true }, 1)).statusCode).toBe(200);
  expect((await api.inject(route)).statusCode).toBe(404);
  await pool.query('UPDATE app_configs SET published=false, value=$2::jsonb WHERE key=$1', [key, JSON.stringify(manifest)]);
  expect((await api.inject(route)).statusCode).toBe(404);
});

it('deletes a single config with CSRF, audit and revision checks, then permits safe key reuse', async () => {
  const key = 'removeMe', other = 'keepMe';
  expect((await save(key, 'original')).statusCode).toBe(200);
  expect((await save(other, null)).statusCode).toBe(200);
  const remove = (expectedRevision: number, headers: Record<string, string> = auth) => admin.inject({
    method: 'DELETE', url: adminPath + '/' + key, headers, payload: { expectedRevision },
  });
  expect((await remove(1, {})).statusCode).toBe(401);
  expect((await remove(1, { ...auth, 'x-csrf-token': 'invalid' })).statusCode).toBe(403);
  expect((await remove(2)).statusCode).toBe(409);
  const results = await Promise.all([remove(1), remove(1)]);
  expect(results.map(result => result.statusCode).sort()).toEqual([200, 409]);
  expect((await api.inject(appPath)).json().data).toEqual({ [other]: null });
  expect((await admin.inject({ url: adminPath, headers: auth })).json().data.items)
    .toEqual([expect.objectContaining({ key: other })]);
  expect((await pool.query('SELECT label,value,published,deleted_at FROM app_configs WHERE key=$1', [key])).rows)
    .toEqual([{ label: null, value: null, published: false, deleted_at: expect.any(Date) }]);
  expect((await pool.query("SELECT reason FROM admin_audit_events WHERE action='app_config.delete' AND admin_id=$1 AND target_id=$2",
    [adminId, key])).rows).toEqual([{ reason: '{"revision":2}' }]);
  const recreated = await save(key, 'replacement');
  expect(recreated.statusCode, recreated.body).toBe(200);
  expect(recreated.json().data.revision).toBe(3);
  expect((await remove(1)).statusCode).toBe(409);
  expect((await save(key, 'stale edit', 1)).statusCode).toBe(409);
  expect((await api.inject(appPath)).json().data).toEqual({ [key]: 'replacement', [other]: null });
});

function save(key: string, value: unknown, expectedRevision = 0, options: { label?: string; headers?: Record<string, string> } = {}) {
  testKeys.add(key);
  return admin.inject({ method: 'PUT', url: adminPath + '/' + encodeURIComponent(key), headers: options.headers ?? auth,
    payload: { value, expectedRevision, label: options.label } });
}

it('creates arbitrary keys from the admin console and preserves every JSON value type in the anonymous App response', async () => {
  const empty = await api.inject(appPath);
  expect(empty.statusCode, empty.body).toBe(200);
  expect(empty.json().data).toEqual({});
  expect(empty.headers['cache-control']).toBe('private, max-age=60');
  const emptyAdmin = await admin.inject({ url: adminPath, headers: auth });
  expect(emptyAdmin.headers['cache-control']).toBe('no-store');
  expect(emptyAdmin.json().data).toEqual({ items: [] });

  const values = {
    Welcome_text: '欢迎来到花火', 'feedback-enabled': false, retryCount: 0, currentOffer: null,
    emptyText: '', supportContact: { email: 'help@example.com', customNote: '仅工作日', hours: [9, 17] },
    supportedChannels: ['wechat', { name: 'email', enabled: true }, null],
  };
  for (const [key, value] of Object.entries(values)) {
    const reply = await save(key, value, 0, { label: '仅后台可见的名称' });
    expect(reply.statusCode, reply.body).toBe(200);
    expect(reply.json().data).toEqual({ key, value, label: '仅后台可见的名称',
      revision: 1, published: true, updatedAt: expect.any(String) });
  }
  const list = await admin.inject({ url: adminPath, headers: auth });
  expect(list.json().data.items).toHaveLength(Object.keys(values).length);
  const published = await api.inject(appPath);
  expect(published.statusCode).toBe(200);
  expect(published.json().data).toEqual(values);
});

it('rejects conflicting creates and edits and audits only committed revisions', async () => {
  const key = 'updatedConfig';
  const create = await Promise.all([save(key, true), save(key, true)]);
  expect(create.map(reply => reply.statusCode).sort()).toEqual([200, 409]);
  expect(create.find(reply => reply.statusCode === 200)!.json().data).toMatchObject({ value: true, label: null, revision: 1 });
  const edits = await Promise.all([
    save(key, 'first', 1, { label: '名称一' }), save(key, ['second'], 1, { label: '名称二' }),
  ]);
  expect(edits.map(reply => reply.statusCode).sort()).toEqual([200, 409]);
  expect(edits.find(reply => reply.statusCode === 409)!.json().error.code).toBe('APP_CONFIG_REVISION_CONFLICT');
  const winner = edits.find(reply => reply.statusCode === 200)!.json().data;
  expect(winner.revision).toBe(2);
  expect((await admin.inject({ url: adminPath, headers: auth })).json().data).toEqual({ items: [winner] });
  expect((await api.inject(appPath)).json().data).toEqual({ [key]: winner.value });
  const events = await pool.query('SELECT action FROM admin_audit_events WHERE admin_id=$1 AND target_id=$2 ORDER BY action',
    [adminId, key]);
  expect(events.rows.map(row => row.action)).toEqual(['app_config.create', 'app_config.update']);
});

it('requires a valid admin session, CSRF token and origin to change a configuration', async () => {
  expect((await api.inject(adminPath)).statusCode).toBe(404);
  expect((await admin.inject(appPath)).statusCode).toBe(404);
  expect((await admin.inject(adminPath)).statusCode).toBe(401);
  expect((await save('sample', 1, 0, { headers: {} })).statusCode).toBe(401);
  expect((await save('sample', 1, 0, { headers: { ...auth, 'x-csrf-token': '' } })).statusCode).toBe(403);
  expect((await save('sample', 1, 0, { headers: { ...auth, origin: 'http://other.test' } })).statusCode).toBe(403);
});

it('rejects invalid keys and payloads before writing', async () => {
  for (const key of ['0startswithdigit', 'key.with.dot', 'bad key', 'a'.repeat(65), '__proto__', 'constructor', 'prototype', 'toString']) {
    const reply = await save(key, 'value');
    expect(reply.statusCode, key).toBe(400);
  }
  const key = 'validKey';
  for (const payload of [
    { expectedRevision: 0 }, { expectedRevision: -1, value: true },
    { expectedRevision: 0, value: true, label: 'a'.repeat(121) },
    { expectedRevision: 0, value: 'data', published: false },
    { expectedRevision: 0, value: { nested: ['a\u0000b'] } },
  ]) {
    expect((await admin.inject({ method: 'PUT', url: adminPath + '/' + key, headers: auth, payload })).statusCode).toBe(400);
  }
  expect((await api.inject(appPath)).json().data).toEqual({});
});

it('only publishes an existing hidden configuration after the operator explicitly saves it', async () => {
  const key = 'previously_hidden';
  testKeys.add(key);
  await pool.query('INSERT INTO app_configs(key,value,published) VALUES($1,$2,false)', [key, JSON.stringify('private fixture')]);
  expect((await api.inject(appPath)).json().data).toEqual({});
  const list = await admin.inject({ url: adminPath, headers: auth });
  expect(list.json().data.items).toEqual([expect.objectContaining({ key, value: 'private fixture', published: false, revision: 1 })]);
  expect((await save(key, 'public value')).statusCode).toBe(409);
  expect((await api.inject(appPath)).json().data).toEqual({});
  const publish = await save(key, 'public value', 1);
  expect(publish.statusCode, publish.body).toBe(200);
  expect(publish.json().data).toMatchObject({ key, value: 'public value', revision: 2, published: true });
  expect((await api.inject(appPath)).json().data).toEqual({ [key]: 'public value' });
});

it('limits table privileges to the API and admin roles and retains a foreign-key-free business schema', async () => {
  const permissions = await pool.query<{ role: string; privilege: string }>(`
    SELECT role, privilege FROM unnest(ARRAY['huahuo_admin','huahuo_api','huahuo_worker','huahuo_scheduler']) AS role
    CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE']) AS privilege
    WHERE has_table_privilege(role, 'public.app_configs', privilege) ORDER BY role, privilege`);
  expect(permissions.rows).toEqual([
    { role: 'huahuo_admin', privilege: 'INSERT' }, { role: 'huahuo_admin', privilege: 'SELECT' },
    { role: 'huahuo_admin', privilege: 'UPDATE' }, { role: 'huahuo_api', privilege: 'SELECT' },
  ]);
  const foreignKeys = await pool.query("SELECT conname FROM pg_constraint WHERE contype='f' AND connamespace='public'::regnamespace");
  expect(foreignKeys.rows).toEqual([]);
});
