import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApiServer } from '../../src/apps/api-server.js';
import { migrate } from '../../src/db/migrate.js';
import { transaction } from '../../src/modules/identity/store.js';
import { issueRecorderRedemptionCodes } from '../../src/modules/membership-redemption/issuance.js';
import { poolFor } from '../../src/plugins/dependencies.js';
import { loadTestConfig } from '../sms-fixture.js';
import { fixtureScopeHeaders, insertFixtureSession, insertFixtureUser, testJwtEnv } from './jwt-fixture.js';

const migrationUrl = process.env.TEST_DATABASE_MIGRATION_URL;
if (!migrationUrl || !/^huahuo_test_/.test(new URL(migrationUrl).pathname.slice(1))) {
  throw new Error('REAL_ISOLATED_TEST_DATABASE_REQUIRED: run scripts/integration.mjs');
}
const migrator = loadTestConfig('migrate', { ...process.env, DATABASE_URL: migrationUrl });
const root = poolFor(migrator);
const bindPath = '/api/v1/recorder-bindings';
const redemptionPath = '/api/v1/membership/redemptions';
const dayMs = 24 * 60 * 60 * 1_000;
const env = {
  ...process.env, ...testJwtEnv, APP_ENV: 'test', LOG_LEVEL: 'silent',
  APP_TOKEN_SECRET: 'recorder-membership-integration'.repeat(2), APP_PUBLIC_BASE_URL: 'http://api.test',
  DATABASE_URL: process.env.TEST_DATABASE_API_URL,
};
let api: Awaited<ReturnType<typeof buildApiServer>>;
let disabledApi: Awaited<ReturnType<typeof buildApiServer>>;

async function account() {
  const userId = await insertFixtureUser(root);
  const bearer = await insertFixtureSession(root, userId);
  return { userId, headers: fixtureScopeHeaders(bearer) };
}
type Account = Awaited<ReturnType<typeof account>>;
const writeHeaders = (user: Account) => ({ ...user.headers, 'x-idempotency-key': randomUUID() });

async function issuedCode(grantDays = 7) {
  const [card] = await transaction(root, tx => issueRecorderRedemptionCodes(tx, 1, grantDays));
  return card!.redemption_code;
}

async function bind(user: Account, deviceId: string) {
  const response = await api.inject({
    method: 'POST', url: bindPath, headers: writeHeaders(user),
    payload: { deviceId, transferMode: 'manual', bindingCode: '000381' },
  });
  expect(response.statusCode, response.body).toBe(200);
  const binding = response.json().data;
  expect(binding).not.toHaveProperty('membershipRedemptionEligible');
  return binding.bindingId as string;
}

const redeem = (user: Account, redemptionCode: string, app = api) =>
  app.inject({ method: 'POST', url: redemptionPath, headers: user.headers, payload: { redemptionCode } });
const useState = async (code: string) => (await root.query('SELECT grant_id FROM redemption_codes WHERE redemption_code=$1', [code])).rows;

async function readRedemptionPrompt(user: Account) {
  const response = await disabledApi.inject({ url: '/api/v1/me/profile', headers: user.headers });
  expect(response.statusCode, response.body).toBe(200);
  return response.json().data.profile.shouldShowRecorderRedemptionPrompt;
}

interface Receipt {
  grantId: string;
  levelCode: string;
  startsAt: string;
  expiresAt: string;
}

describe('independent membership redemption against isolated PostgreSQL and Redis', () => {
  beforeAll(async () => {
    await migrate(migrator);
    api = await buildApiServer({ config: loadTestConfig('api-server', { ...env, BILLING_MODE: 'development' }) });
    disabledApi = await buildApiServer({ config: loadTestConfig('api-server', { ...env, BILLING_MODE: 'disabled' }) });
  });
  afterAll(async () => {
    try { await Promise.all([api?.close(), disabledApi?.close()]); }
    finally { await root.end(); }
  });

  it('requires login, rejects legacy formats, and distinguishes unregistered codes', async () => {
    const [user, code] = await Promise.all([account(), issuedCode()]);
    const request = { method: 'POST', url: redemptionPath, payload: { redemptionCode: code } } as const;
    expect((await api.inject(request)).statusCode).toBe(401);
    const invalidBody = await api.inject({ ...request, headers: user.headers, payload: {
      redemptionCode: code, bindingId: randomUUID(),
    } });
    expect(invalidBody.statusCode).toBe(400);
    expect(invalidBody.json().error.code).toBe('BAD_REQUEST');

    for (const input of ['1-ABCDE-F2345', '1ABCDE23456', '7KF2-D9C4-RX8Q', '7KF2D9C4RX8O', '7KF2D9C4RX8K']) {
      const invalid = await redeem(user, input);
      expect(invalid.statusCode).toBe(400);
      expect(invalid.json().error.code).toBe('RECORDER_REDEMPTION_CODE_INVALID');
    }
    const unavailable = await redeem(user, 'ZZZZZZZZZZZZ');
    expect(unavailable.statusCode).toBe(404);
    expect(unavailable.json().error.code).toBe('RECORDER_REDEMPTION_UNAVAILABLE');

    expect(await useState(code)).toEqual([{ grant_id: null }]);
  });

  it('redeems and reads membership with billing disabled, without creating a credit account', async () => {
    const [user, other, code] = await Promise.all([account(), account(), issuedCode(90)]);
    const url = '/api/v1/membership';
    const read = (who: Account) => disabledApi.inject({ url, headers: who.headers });
    expect((await disabledApi.inject({ url })).statusCode).toBe(401);
    const free = { membership: { membershipId: null, levelCode: 'free', status: 'active', expiresAt: null } };
    expect((await read(user)).json().data).toEqual(free);
    expect((await root.query('SELECT user_id FROM account_memberships WHERE user_id=$1', [user.userId])).rows).toEqual([]);

    const granted = await redeem(user, code, disabledApi);
    expect(granted.statusCode, granted.body).toBe(200);
    const receipt = granted.json<{ data: Receipt }>().data;
    expect(Date.parse(receipt.expiresAt) - Date.parse(receipt.startsAt)).toBe(90 * dayMs);
    const status = await read(user);
    expect(status.json().data).toEqual({ membership: {
      membershipId: expect.any(String), levelCode: 'pro', status: 'active', expiresAt: receipt.expiresAt,
    } });
    expect((await read(other)).json().data).toEqual(free);
    expect((await redeem(user, code, disabledApi)).json().data).toEqual(receipt);
    expect((await redeem(other, code, disabledApi)).json().error.code).toBe('RECORDER_REDEMPTION_USED');
    expect(await useState(code)).toEqual([{ grant_id: receipt.grantId }]);
    expect((await disabledApi.inject({ url: '/api/v1/account/credits', headers: user.headers })).statusCode).toBe(404);
    expect((await root.query(`SELECT
      (SELECT count(*)::int FROM credit_lots WHERE user_id=$1) AS lots,
      (SELECT count(*)::int FROM usage_periods WHERE user_id=$1) AS periods,
      (SELECT count(*)::int FROM credit_ledger_entries WHERE user_id=$1) AS entries`, [user.userId])).rows)
      .toEqual([{ lots: 0, periods: 0, entries: 0 }]);
  });

  it('keeps the billing policy check on credits only when the policy mode does not match', async () => {
    const mismatched = await buildApiServer({ config: loadTestConfig('api-server', { ...env, BILLING_MODE: 'live' }) });
    try {
      const [user, code] = await Promise.all([account(), issuedCode()]);
      const credits = () => mismatched.inject({ url: '/api/v1/account/credits', headers: user.headers });
      expect((await credits()).json().error.code).toBe('BILLING_POLICY_UNAVAILABLE');
      expect((await redeem(user, code, mismatched)).statusCode).toBe(200);
      const result = await mismatched.inject({ url: '/api/v1/membership', headers: user.headers });
      expect(result.json().data.membership.levelCode).toBe('pro');
      expect((await credits()).json().error.code).toBe('BILLING_POLICY_UNAVAILABLE');
    } finally { await mismatched.close(); }
  });

  it('does not initialize credits on a status read or change existing credit balances on redemption', async () => {
    const [user, code] = await Promise.all([account(), issuedCode()]);
    const get = (url: string) => api.inject({ url, headers: user.headers });
    expect((await get('/api/v1/membership')).json().data.membership.levelCode).toBe('free');
    expect((await root.query('SELECT user_id FROM credit_lots WHERE user_id=$1', [user.userId])).rows).toEqual([]);
    const before = (await get('/api/v1/account/credits')).json().data;
    expect(before.monthlyCredit.quotaCredits).toBe(10_000_000);
    expect((await redeem(user, code, disabledApi)).statusCode).toBe(200);
    const after = (await get('/api/v1/account/credits')).json().data;
    expect(after.membership.membershipId).toBe(before.membership.membershipId);
    expect(after.membership.levelCode).toBe('pro');
    expect({ ...after, membership: before.membership }).toEqual(before);
    expect((await get('/api/v1/membership')).json().data).toEqual({ membership: after.membership });
  });

  it('rolls back an unrepresentable expiry without a billing error or consuming the code', async () => {
    const [user, code] = await Promise.all([account(), issuedCode()]);
    await root.query('UPDATE redemption_codes SET grant_days=2147483647 WHERE redemption_code=$1', [code]);
    const failed = await redeem(user, code, disabledApi);
    expect(failed.statusCode).toBe(503);
    expect(failed.json().error.code).toBe('MEMBERSHIP_GRANT_UNAVAILABLE');
    expect(await useState(code)).toEqual([{ grant_id: null }]);
    expect((await root.query('SELECT user_id FROM account_memberships WHERE user_id=$1', [user.userId])).rows).toEqual([]);
  });

  it('issues exactly seven days to an unbound account and preserves the original receipt', async () => {
    const [user, code] = await Promise.all([account(), issuedCode(7)]);
    const first = await redeem(user, ' ' + code.toLowerCase() + ' ');
    expect(first.statusCode, first.body).toBe(200);
    const receipt = first.json<{ data: Receipt }>().data;
    expect(Date.parse(receipt.expiresAt) - Date.parse(receipt.startsAt)).toBe(7 * dayMs);
    expect((await redeem(user, code)).json().data).toEqual(receipt);
    expect((await redeem(user, code, disabledApi)).json().data).toEqual(receipt);
    expect((await root.query(
      `SELECT g.user_id,g.source_kind,g.level_code,g.starts_at,g.expires_at,m.status,m.expires_at AS current_expiry
        FROM redemption_codes r
        JOIN membership_grants g ON g.grant_id=r.grant_id
        JOIN account_memberships m ON m.user_id=g.user_id WHERE r.redemption_code=$1`, [code],
    )).rows).toEqual([{ user_id: user.userId, source_kind: 'recorder_card_redemption', level_code: 'pro',
      starts_at: new Date(receipt.startsAt), expires_at: new Date(receipt.expiresAt),
      status: 'active', current_expiry: new Date(receipt.expiresAt) }]);
    expect((await root.query('SELECT lot_id FROM credit_lots WHERE user_id=$1', [user.userId])).rows).toEqual([]);
  });

  it('keeps bindings independent and returns the original receipt after a device transfer', async () => {
    const [holder, nextAccount, code] = await Promise.all([account(), account(), issuedCode()]);
    const deviceId = randomBytes(5).toString('hex').toUpperCase();
    expect(await readRedemptionPrompt(holder)).toBe(false);
    const bindingId = await bind(holder, deviceId);
    expect(await readRedemptionPrompt(holder)).toBe(true);
    expect(await readRedemptionPrompt(nextAccount)).toBe(false);
    const bindings = await api.inject({ url: bindPath, headers: holder.headers });
    expect(bindings.json().data.items[0]).not.toHaveProperty('membershipRedemptionEligible');
    const valid = await redeem(nextAccount, code);
    expect(valid.statusCode, valid.body).toBe(200);
    expect(await readRedemptionPrompt(holder)).toBe(true);
    const unbound = await api.inject({ method: 'DELETE', url: bindPath + '/' + bindingId, headers: writeHeaders(holder) });
    expect(unbound.statusCode, unbound.body).toBe(200);
    expect(await readRedemptionPrompt(holder)).toBe(false);
    await bind(nextAccount, deviceId);
    expect(await readRedemptionPrompt(nextAccount)).toBe(false);
    expect((await redeem(nextAccount, code)).json().data).toEqual(valid.json().data);
    const used = await redeem(holder, code);
    expect(used.statusCode, used.body).toBe(409);
    expect(used.json().error.code).toBe('RECORDER_REDEMPTION_USED');
    expect(used.body).not.toContain(nextAccount.userId);
  });

  it('returns a single one-day receipt for concurrent retries by one account', async () => {
    const [user, code] = await Promise.all([account(), issuedCode(1)]);
    await bind(user, randomBytes(5).toString('hex').toUpperCase());
    expect(await readRedemptionPrompt(user)).toBe(true);
    const results = await Promise.all([redeem(user, code), redeem(user, code), redeem(user, code)]);
    for (const result of results) expect(result.statusCode, result.body).toBe(200);
    expect(await readRedemptionPrompt(user)).toBe(false);
    const receipts = results.map(result => result.json<{ data: Receipt }>().data);
    const receipt = receipts[0]!;
    expect(receipts).toEqual([receipt, receipt, receipt]);
    expect(Date.parse(receipt.expiresAt) - Date.parse(receipt.startsAt)).toBe(dayMs);
    expect((await root.query('SELECT grant_id FROM membership_grants WHERE user_id=$1', [user.userId])).rows)
      .toEqual([{ grant_id: receipt.grantId }]);
  });

  it('allows only one of two concurrent accounts to claim the same code', async () => {
    const [first, second, code] = await Promise.all([account(), account(), issuedCode()]);
    const results = await Promise.all([redeem(first, code), redeem(second, code)]);
    expect(results.map(result => result.statusCode).sort()).toEqual([200, 409]);
    const accepted = results.find(result => result.statusCode === 200)!;
    const refused = results.find(result => result.statusCode === 409)!;
    expect(refused.json().error.code).toBe('RECORDER_REDEMPTION_USED');
    const receipt = accepted.json<{ data: Receipt }>().data;
    expect(await useState(code)).toEqual([{ grant_id: receipt.grantId }]);
    expect((await root.query('SELECT grant_id FROM membership_grants WHERE user_id=ANY($1::uuid[])',
      [[first.userId, second.userId]])).rows).toEqual([{ grant_id: receipt.grantId }]);
  });

  it('serializes distinct codes for one account while membership stacking is pending', async () => {
    const [user, first, second] = await Promise.all([account(), issuedCode(7), issuedCode(30)]);
    const results = await Promise.all([redeem(user, first), redeem(user, second)]);
    expect(results.map(result => result.statusCode).sort()).toEqual([200, 409]);
    const accepted = results.find(result => result.statusCode === 200)!;
    const refused = results.find(result => result.statusCode === 409)!;
    const receipt = accepted.json<{ data: Receipt }>().data;
    expect(refused.json().error.code).toBe('RECORDER_MEMBERSHIP_CONFLICT');
    expect((await root.query('SELECT grant_id FROM membership_grants WHERE user_id=$1', [user.userId])).rows)
      .toEqual([{ grant_id: receipt.grantId }]);
    expect((await root.query('SELECT grant_id FROM redemption_codes WHERE redemption_code=ANY($1::text[])',
      [[first, second]])).rows).toEqual(expect.arrayContaining([{ grant_id: null }, { grant_id: receipt.grantId }]));
  });

  it.each(['pro', 'max', 'pilot_paid'])('keeps existing %s benefits and leaves the code usable', async level => {
    const [user, code] = await Promise.all([account(), issuedCode()]);
    const expiry = level === 'pilot_paid' ? null : new Date(Date.UTC(new Date().getUTCFullYear() + 1, 1, 1));
    await root.query(`INSERT INTO account_memberships(membership_id,user_id,level_code,status,policy_version,source,expires_at)
      VALUES ($1,$2,$3,'active','credit-policy-v1','fixture',$4)`, [randomUUID(), user.userId, level, expiry]);
    const rejected = await redeem(user, code);
    expect(rejected.statusCode, rejected.body).toBe(409);
    expect(rejected.json().error.code).toBe('RECORDER_MEMBERSHIP_CONFLICT');
    await bind(user, randomBytes(5).toString('hex').toUpperCase());
    expect(await readRedemptionPrompt(user)).toBe(true);
    expect(await useState(code)).toEqual([{ grant_id: null }]);
    expect((await root.query('SELECT grant_id FROM membership_grants WHERE user_id=$1', [user.userId])).rows).toEqual([]);
    expect((await root.query('SELECT level_code,expires_at FROM account_memberships WHERE user_id=$1',
      [user.userId])).rows).toEqual([{ level_code: level, expires_at: expiry }]);
    const recipient = await account();
    expect((await redeem(recipient, code)).statusCode).toBe(200);
  });

  it('lets an expired member redeem and reports the configured new 30-day entitlement', async () => {
    const [user, code] = await Promise.all([account(), issuedCode(30)]);
    const oldExpiry = new Date('2020-01-01T00:00:00.000Z');
    await root.query(`INSERT INTO account_memberships(membership_id,user_id,level_code,status,policy_version,source,expires_at)
      VALUES ($1,$2,'pro','active','credit-policy-v1','fixture',$3)`, [randomUUID(), user.userId, oldExpiry]);
    const membership = () => api.inject({ url: '/api/v1/membership', headers: user.headers });
    expect((await membership()).json().data.membership).toMatchObject({ status: 'expired', expiresAt: oldExpiry.toISOString() });
    const accepted = await redeem(user, code);
    expect(accepted.statusCode, accepted.body).toBe(200);
    const receipt = accepted.json<{ data: Receipt }>().data;
    expect(Date.parse(receipt.expiresAt) - Date.parse(receipt.startsAt)).toBe(30 * dayMs);
    expect((await membership()).json().data.membership).toMatchObject({ status: 'active', expiresAt: receipt.expiresAt });
  });

  it('rolls back both membership writes when the code cannot be marked used', async () => {
    const [user, code] = await Promise.all([account(), issuedCode()]);
    await root.query('REVOKE UPDATE(updated_at) ON public.redemption_codes FROM huahuo_api');
    try {
      const failed = await redeem(user, code);
      expect(failed.statusCode, failed.body).toBe(500);
      expect(await useState(code)).toEqual([{ grant_id: null }]);
      expect((await root.query('SELECT grant_id FROM membership_grants WHERE user_id=$1', [user.userId])).rows).toEqual([]);
      expect((await root.query('SELECT membership_id FROM account_memberships WHERE user_id=$1', [user.userId])).rows).toEqual([]);
    } finally {
      await root.query('GRANT UPDATE(updated_at) ON public.redemption_codes TO huahuo_api');
    }
    expect((await redeem(user, code)).statusCode).toBe(200);
  });
});
