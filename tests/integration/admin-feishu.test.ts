import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { buildAdminServer } from '../../src/apps/admin.js';
import { loadConfig } from '../../src/config/config.js';
import { migrate } from '../../src/db/migrate.js';
import { poolFor } from '../../src/plugins/dependencies.js';

const url = process.env.TEST_DATABASE_MIGRATION_URL;
if (!url || !/^huahuo_test_[a-z0-9_]+$/.test(new URL(url).pathname.slice(1))) throw new Error('ISOLATED_TEST_DATABASE_REQUIRED');
const migration = loadConfig('migrate', { DATABASE_URL: url });
const root = poolFor(migration);
const config = loadConfig('admin', { ...process.env, DATABASE_URL: process.env.TEST_DATABASE_ADMIN_URL, LOG_LEVEL: 'silent', APP_ENV: 'test',
  ADMIN_PUBLIC_BASE_URL: 'http://127.0.0.1:4301', ADMIN_SESSION_SECRET: randomBytes(32).toString('hex'),
  HUAHUO_AUTH_URL: 'http://huahuo-auth:8080', HUAHUO_AUTH_PUBLIC_ORIGIN: 'http://127.0.0.1:4180', HUAHUO_AUTH_ENVIRONMENT: 'test',
  HUAHUO_AUTH_CLIENT_SECRET: randomBytes(32).toString('hex') });
const openId = `ou_${randomUUID()}`, tenant = 'tenant_test', subject = tenant + '/' + openId;
let app: FastifyInstance;
beforeAll(async () => { await migrate(migration); app = await buildAdminServer({ config }); });
afterAll(async () => {
  await app?.close();
  const ids = await root.query('SELECT id FROM admin_users WHERE feishu_subject=$1', [subject]);
  for (const { id } of ids.rows) { await root.query('DELETE FROM admin_sessions WHERE admin_id=$1', [id]); await root.query('DELETE FROM admin_audit_events WHERE admin_id=$1', [id]); }
  await root.query('DELETE FROM admin_users WHERE feishu_subject=$1', [subject]); await root.end();
});

it('redeems verified organization identities through the callback, with live role changes, revocation and local account disablement', async () => {
  const ticket = randomBytes(32).toString('base64url'); let expected = '', name = '测试成员', roleKey = 'operator';
  const send = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    const headers = new Headers(init?.headers), body = JSON.parse(String(init?.body));
    expect(headers.get('x-auth-client')).toBe('huahuo-admin'); expect(headers.get('x-auth-environment')).toBe('test');
    if (String(url).endsWith('/flows')) { expected = body.challenge; return Response.json({ flow: ticket }); }
    if (String(url).endsWith('/access')) {
      expect(body).toEqual({ openId, tenantKey: tenant });
      return roleKey ? Response.json({ roleKey, environment: 'test' }) : new Response(null, { status: 403 });
    }
    if (!expected || body.ticket !== ticket || createHash('sha256').update(body.verifier).digest('base64url') !== expected) return new Response(null, { status: 401 });
    expected = ''; return Response.json({ roleKey, openId, tenantKey: tenant, name, method: 'oauth', environment: 'test' });
  });
  try {
    const login = async () => {
      const start = await app.inject('/admin/api/v1/feishu/start');
      expect(start.headers.location).toBe('http://127.0.0.1:4180/login?flow=' + ticket);
      const proof = start.cookies.find(c => c.name === 'hh_feishu_huahuo_admin')!;
      const path = '/admin/api/v1/feishu/callback?ticket=' + ticket;
      expect((await app.inject(path)).headers.location).toBe('/admin?feishu=failed');
      return app.inject({ url: path, cookies: { [proof.name]: proof.value } });
    };
    const signed = await login(); expect(signed.headers.location).toBe('/admin');
    expect(signed.cookies.find(c => c.name === 'hh_feishu_huahuo_admin')?.maxAge).toBe(0);
    const session = signed.cookies.find(c => c.name === 'hh_admin_session')!;
    const me = () => app.inject({ url: '/admin/api/v1/me', cookies: { hh_admin_session: session.value } });
    const first = (await me()).json().data.admin;
    expect(first).toMatchObject({ username: name, role: 'operator' });
    const catalogHeaders = {
      authorization: 'Bearer ' + createHmac('sha256', config.feishuLogin!.token).update('huahuo-auth/role-catalog/v1').digest('base64url'),
      'x-auth-client': 'huahuo-admin', 'x-auth-environment': 'test',
    };
    expect((await app.inject('/admin/api/v1/roles')).statusCode).toBe(401);
    expect((await app.inject({ url: '/admin/api/v1/roles', headers: catalogHeaders })).json().roles.map((r: {key:string}) => r.key)).toEqual(['operator','superadmin']);
    const csrf = (await me()).json().data.csrfToken;
    const target = randomUUID();
    const protectedAction = () => app.inject({ method: 'POST', url: '/admin/api/v1/sessions/' + target + '/revoke',
      cookies: { hh_admin_session: session.value }, headers: { origin: config.adminOrigin, 'x-csrf-token': csrf }, payload: { reason: '资格验证' } });
    expect((await protectedAction()).json().error.code).toBe('ADMIN_FORBIDDEN');
    roleKey = 'superadmin';
    expect((await me()).json().data.admin.role).toBe('superadmin');
    expect((await protectedAction()).json().error.code).toBe('ADMIN_NOT_FOUND');
    roleKey = 'operator';
    expect((await protectedAction()).json().error.code).toBe('ADMIN_FORBIDDEN');
    roleKey = '';
    expect((await me()).statusCode).toBe(403);
    roleKey = 'superadmin';
    name = '更新后的飞书姓名'; expect((await login()).headers.location).toBe('/admin');
    expect((await me()).json().data.admin).toEqual({ ...first, username: name, role: 'superadmin' });
    await root.query('UPDATE admin_users SET disabled=true WHERE id=$1', [first.adminId]);
    const disabled = await login();
    expect(disabled.headers.location).toBe('/admin?feishu=denied');
    expect(disabled.cookies.find(c => c.name === 'hh_admin_session')).toMatchObject({value: '', maxAge: 0});
    expect((await me()).statusCode).toBe(401);
    const audit = await root.query("SELECT reason FROM admin_audit_events WHERE admin_id=$1 AND action='admin.login.feishu'", [first.adminId]);
    expect(audit.rowCount).toBe(2); expect(JSON.parse(audit.rows[0].reason)).toMatchObject({ tenantKey: tenant, openId, environment: 'test', method: 'oauth' });
    expect((await app.inject({ method: 'POST', url: '/admin/api/v1/login', headers: { origin: config.adminOrigin }, payload: { username: 'admin', password: 'unused' } })).statusCode).toBe(403);
  } finally { send.mockRestore(); }
});
