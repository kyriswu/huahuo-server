import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildAdminServer } from '../../src/apps/admin.js';
import { buildApiServer } from '../../src/apps/api-server.js';
import { migrate } from '../../src/db/migrate.js';
import { hashPassword } from '../../src/modules/identity/crypto.js';
import { poolFor } from '../../src/plugins/dependencies.js';
import { loadTestConfig } from '../sms-fixture.js';
import { fixtureScopeHeaders, insertFixtureSession, insertFixtureUser, testJwtEnv } from './jwt-fixture.js';

const migrationUrl = process.env.TEST_DATABASE_MIGRATION_URL;
if (!migrationUrl || !/^huahuo_test_/.test(new URL(migrationUrl).pathname.slice(1))) {
  throw new Error('REAL_ISOLATED_TEST_DATABASE_REQUIRED: run scripts/integration.mjs');
}
const env = {
  ...process.env, ...testJwtEnv, APP_ENV: 'test', LOG_LEVEL: 'silent',
  APP_PUBLIC_BASE_URL: 'http://api.test', APP_TOKEN_SECRET: 'redemption-app-fixture'.repeat(2),
  ADMIN_PUBLIC_BASE_URL: 'http://localhost:4301', ADMIN_SESSION_SECRET: 'redemption-admin-fixture'.repeat(2),
};
const adminConfig = loadTestConfig('admin', { ...env, DATABASE_URL: process.env.TEST_DATABASE_ADMIN_URL });
const migrator = loadTestConfig('migrate', { ...env, DATABASE_URL: migrationUrl });
const root = poolFor(migrator);
const path = '/admin/api/v1/redemption-codes';
const payload = { count: 3, grantDays: 7 };
const superadminId = randomUUID();
const operatorId = randomUUID();
const adminIds = [superadminId, operatorId];
const userIds: string[] = [];
const generatedCodes: string[] = [];
let admin: Awaited<ReturnType<typeof buildAdminServer>>;
let api: Awaited<ReturnType<typeof buildApiServer>>;
let supervisor: Record<string, string>;
let operator: Record<string, string>;

async function signIn(id: string, role: 'superadmin' | 'operator'): Promise<Record<string, string>> {
  const username = `redemption-${id}`;
  const password = 'isolated-redemption-admin-password';
  await root.query('INSERT INTO admin_users(id,username,password_hash,role) VALUES($1,$2,$3,$4)',
    [id, username, await hashPassword(password), role]);
  const origin = adminConfig.adminOrigin!;
  const response = await admin.inject({ method: 'POST', url: '/admin/api/v1/login', headers: { origin },
    payload: { username, password }, remoteAddress: role === 'superadmin' ? '127.91.0.1' : '127.91.0.2' });
  expect(response.statusCode).toBe(200);
  return {
    origin,
    cookie: String(response.headers['set-cookie']).split(';')[0]!,
    'x-csrf-token': response.json().data.csrfToken,
  };
}

function generate(headers: Record<string, string>, input = payload, key = randomUUID() as string) {
  return admin.inject({ method: 'POST', url: path, payload: input, headers: { ...headers, 'x-idempotency-key': key } });
}

describe('admin redemption code issuance against isolated PostgreSQL and Redis', () => {
  beforeAll(async () => {
    await migrate(migrator);
    admin = await buildAdminServer({ config: adminConfig });
    api = await buildApiServer({ config: loadTestConfig('api-server', {
      ...env, BILLING_MODE: 'development', DATABASE_URL: process.env.TEST_DATABASE_API_URL,
    }) });
    supervisor = await signIn(superadminId, 'superadmin');
    operator = await signIn(operatorId, 'operator');
  });
  afterAll(async () => {
    try {
      await Promise.all([admin?.close(), api?.close()]);
      await root.query('DELETE FROM redemption_codes WHERE redemption_code=ANY($1::text[])', [generatedCodes]);
      await root.query('DELETE FROM membership_grants WHERE user_id=ANY($1::uuid[])', [userIds]);
      await root.query('DELETE FROM account_memberships WHERE user_id=ANY($1::uuid[])', [userIds]);
      await root.query('DELETE FROM user_sessions WHERE user_id=ANY($1::uuid[])', [userIds]);
      await root.query('DELETE FROM users WHERE id=ANY($1::uuid[])', [userIds]);
      await root.query('DELETE FROM api_idempotency WHERE scope=ANY($1::text[])', [adminIds]);
      await root.query('DELETE FROM admin_sessions WHERE admin_id=ANY($1::uuid[])', [adminIds]);
      await root.query('DELETE FROM admin_audit_events WHERE admin_id=ANY($1::uuid[])', [adminIds]);
      await root.query('DELETE FROM admin_users WHERE id=ANY($1::uuid[])', [adminIds]);
    }
    finally { await root.end(); }
  });

  it('requires a superadmin session and same-origin CSRF, and has no App route', async () => {
    expect((await admin.inject(path)).statusCode).toBe(401);
    expect((await generate({})).statusCode).toBe(401);
    expect((await admin.inject({ url: path, headers: operator })).statusCode).toBe(403);
    expect((await generate(operator)).statusCode).toBe(403);
    expect((await generate({ ...supervisor, 'x-csrf-token': 'bad' })).json().error.code).toBe('CSRF_INVALID');
    expect((await generate({ ...supervisor, origin: 'http://untrusted.test' })).json().error.code).toBe('CSRF_ORIGIN_INVALID');
    expect((await api.inject({ url: path, headers: supervisor })).statusCode).toBe(404);
  });

  it('generates one batch for a retried request and lists code state as users redeem', async () => {
    const count = async () => Number((await root.query('SELECT count(*) AS total FROM redemption_codes')).rows[0].total);
    const before = await count();
    const key = randomUUID();
    const both = await Promise.all([generate(supervisor, payload, key), generate(supervisor, payload, key)]);
    for (const response of both) {
      expect(response.statusCode, response.body).toBe(200);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.json().data).toEqual({ count: 3 });
    }
    expect(await count()).toBe(before + 3);
    const conflict = await generate(supervisor, { ...payload, grantDays: 1 }, key);
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().error.code).toBe('IDEMPOTENCY_CONFLICT');
    expect((await root.query("SELECT reason FROM admin_audit_events WHERE admin_id=$1 AND action='redemption-code.generate'",
      [superadminId])).rows).toEqual([{ reason: JSON.stringify(payload) }]);

    const first = await admin.inject({ url: path + '?page=1&pageSize=2', headers: supervisor });
    expect(first.statusCode, first.body).toBe(200);
    expect(first.headers['cache-control']).toBe('no-store');
    expect(first.json().data).toMatchObject({ page: 1, pageSize: 2, total: before + 3 });
    const items = first.json().data.items;
    generatedCodes.push(...items.map((item: { redemptionCode: string }) => item.redemptionCode));
    expect(items).toHaveLength(2);
    for (const item of items) {
      expect(item).toEqual({ redemptionCode: expect.stringMatching(/^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{12}$/),
        grantDays: 7, redeemed: false, createdAt: expect.any(String) });
    }
    expect(items[0].redemptionCode > items[1].redemptionCode).toBe(true);
    const second = await admin.inject({ url: path + '?page=2&pageSize=2', headers: supervisor });
    expect(second.statusCode).toBe(200);
    generatedCodes.push(second.json().data.items[0].redemptionCode);
    expect(second.json().data.items[0]).toMatchObject({ grantDays: 7, redeemed: false });
    expect(second.json().data.items[0].redemptionCode < items[1].redemptionCode).toBe(true);

    const redemptionCode = items[0].redemptionCode;
    const userId = await insertFixtureUser(root);
    userIds.push(userId);
    const token = await insertFixtureSession(root, userId);
    const redeemed = await api.inject({ method: 'POST', url: '/api/v1/membership/redemptions',
      headers: fixtureScopeHeaders(token), payload: { redemptionCode } });
    expect(redeemed.statusCode, redeemed.body).toBe(200);
    const { startsAt, expiresAt } = redeemed.json().data;
    expect(Date.parse(expiresAt) - Date.parse(startsAt)).toBe(7 * 86400000);
    const after = await admin.inject({ url: path + '?page=1&pageSize=1', headers: supervisor });
    expect(after.json().data.items).toEqual([{ ...items[0], redeemed: true }]);
  });

  it('rejects invalid quantity or days and requires an idempotency key', async () => {
    const missingKey = await admin.inject({ method: 'POST', url: path, headers: supervisor, payload });
    expect(missingKey.json().error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
    for (const input of [{ count: 0, grantDays: 7 }, { count: 10001, grantDays: 7 },
      { count: 1, grantDays: 1.5 }, { count: 1, grantDays: 0 }, { count: 1, grantDays: 2_147_483_647 }]) {
      expect((await generate(supervisor, input)).statusCode).toBe(400);
    }
    await expect(root.query("INSERT INTO redemption_codes(redemption_code,grant_days) VALUES ('7KF2D9C4RX9Q',0)"))
      .rejects.toMatchObject({ code: '23514' });
  });
});
