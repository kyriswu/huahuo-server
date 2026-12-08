import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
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
    APP_PUBLIC_BASE_URL: 'http://api.test', ADMIN_PUBLIC_BASE_URL: origin };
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
  await pool.query('DELETE FROM app_configs WHERE key = ANY($1::text[])', [[...testKeys]]);
  testKeys.clear();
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
