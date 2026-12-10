import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApiServer } from '../../src/apps/api-server.js';
import { migrate } from '../../src/db/migrate.js';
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
const randomBody = () => randomBytes(5).toString('hex').toUpperCase().slice(0, 9);

async function issuedCard() {
  const deviceId = '0' + randomBody();
  const code = '1A' + randomBody();
  await root.query('INSERT INTO recorder_redemption_codes(device_id,redemption_code) VALUES ($1,$2)', [deviceId, code]);
  return { deviceId, code };
}

async function bind(user: Account, deviceId: string) {
  const response = await api.inject({
    method: 'POST', url: bindPath, headers: writeHeaders(user),
    payload: { deviceId, transferMode: 'manual', bindingCode: '000381' },
  });
  expect(response.statusCode, response.body).toBe(200);
  return response.json<{ data: { bindingId: string; membershipRedemptionEligible?: boolean } }>().data;
}

async function unbind(user: Account, bindingId: string) {
  const response = await api.inject({
    method: 'DELETE', url: bindPath + '/' + bindingId, headers: writeHeaders(user),
  });
  expect(response.statusCode, response.body).toBe(200);
}

const redeem = (user: Account, redemptionCode: string) =>
  api.inject({ method: 'POST', url: redemptionPath, headers: user.headers, payload: { redemptionCode } });
const redemptionEligibility = async (user: Account, deviceId: string) => (await api.inject({
  url: bindPath, query: { deviceId }, headers: user.headers,
})).json<{ data: { items: { membershipRedemptionEligible?: boolean }[] } }>().data.items[0]?.membershipRedemptionEligible;

interface Receipt {
  grantId: string;
  levelCode: string;
  startsAt: string;
  expiresAt: string;
}

describe('recorder membership redemption against isolated PostgreSQL and Redis', () => {
  beforeAll(async () => {
    await migrate(migrator);
    api = await buildApiServer({ config: loadTestConfig('api-server', { ...env, BILLING_MODE: 'development' }) });
    disabledApi = await buildApiServer({ config: loadTestConfig('api-server', { ...env, BILLING_MODE: 'disabled' }) });
  });
  afterAll(async () => {
    try { await Promise.all([api?.close(), disabledApi?.close()]); }
    finally { await root.end(); }
  });

  it('validates auth, request body, issuance and active ownership', async () => {
    const [user, card] = await Promise.all([account(), issuedCard()]);
    const request = { method: 'POST', url: redemptionPath, payload: { redemptionCode: card.code } } as const;
    expect((await api.inject(request)).statusCode).toBe(401);
    expect((await api.inject({ ...request, headers: user.headers, payload: {
      redemptionCode: card.code, bindingId: randomUUID(),
    } })).statusCode).toBe(400);
    for (const invalid of ['1-A123-ABCDE', '2A1234ABCDE', '1Ａ1234ABCDE']) {
      expect((await redeem(user, invalid)).statusCode).toBe(400);
    }
    for (const code of [card.code, '1F' + randomBody()]) {
      const unavailable = await redeem(user, code);
      expect(unavailable.statusCode).toBe(404);
      expect(unavailable.json().error.code).toBe('RECORDER_REDEMPTION_UNAVAILABLE');
    }
    await bind(user, card.deviceId);
    const disabled = await disabledApi.inject({ ...request, headers: user.headers });
    expect(disabled.statusCode).toBe(503);
    expect((await root.query('SELECT grant_id FROM recorder_redemption_codes WHERE device_id=$1',
      [card.deviceId])).rows).toEqual([{ grant_id: null }]);
  });

  it('lets the new owner claim an unused card and retains the original grant after another transfer', async () => {
    const [original, recipient, card] = await Promise.all([account(), account(), issuedCard()]);
    const originalBinding = await bind(original, card.deviceId);
    expect(originalBinding.membershipRedemptionEligible).toBe(true);
    await unbind(original, originalBinding.bindingId);

    const recipientBinding = await bind(recipient, card.deviceId);
    expect(recipientBinding.membershipRedemptionEligible).toBe(true);
    expect(await redemptionEligibility(recipient, card.deviceId)).toBe(true);
    expect((await redeem(original, card.code)).json().error.code).toBe('RECORDER_REDEMPTION_UNAVAILABLE');
    const printed = ('1-' + card.code.slice(1, 6) + '-' + card.code.slice(6)).toLowerCase();
    const first = await redeem(recipient, printed);
    expect(first.statusCode, first.body).toBe(200);
    const receipt = first.json<{ data: Receipt }>().data;
    expect(receipt).toEqual({ grantId: expect.any(String), levelCode: 'pro', startsAt: expect.any(String), expiresAt: expect.any(String) });
    expect(Date.parse(receipt.expiresAt)).toBeGreaterThan(Date.parse(receipt.startsAt));
    expect((await redeem(recipient, card.code)).json().data).toEqual(receipt);
    expect(await redemptionEligibility(recipient, card.deviceId)).toBe(false);
    expect((await root.query(
      `SELECT m.user_id,m.source_kind,m.level_code,m.starts_at,m.expires_at,g.status,g.expires_at AS current_expiry
        FROM recorder_redemption_codes r
        JOIN member m ON m.grant_id=r.grant_id
        JOIN account_memberships g ON g.user_id=m.user_id WHERE r.device_id=$1`, [card.deviceId],
    )).rows).toEqual([{ user_id: recipient.userId, source_kind: 'recorder_card_redemption', level_code: 'pro',
      starts_at: new Date(receipt.startsAt), expires_at: new Date(receipt.expiresAt),
      status: 'active', current_expiry: new Date(receipt.expiresAt) }]);
    expect((await root.query('SELECT lot_id FROM credit_lots WHERE user_id=$1', [recipient.userId])).rows)
      .toEqual([]);

    await unbind(recipient, recipientBinding.bindingId);
    expect((await bind(original, card.deviceId)).membershipRedemptionEligible).toBe(false);
    const used = await redeem(original, card.code);
    expect(used.statusCode).toBe(409);
    expect(used.json().error.code).toBe('RECORDER_REDEMPTION_USED');
    expect(used.body).not.toContain(recipient.userId);
    expect((await root.query('SELECT user_id FROM member WHERE user_id=ANY($1::uuid[])',
      [[original.userId, recipient.userId]])).rows).toEqual([{ user_id: recipient.userId }]);
  });

  it('returns the same three-month receipt for concurrent requests', async () => {
    const [user, card] = await Promise.all([account(), issuedCard()]);
    await bind(user, card.deviceId);
    const results = await Promise.all([redeem(user, card.code), redeem(user, card.code), redeem(user, card.code)]);
    for (const result of results) expect(result.statusCode, result.body).toBe(200);
    const receipts = results.map(result => result.json<{ data: Receipt }>().data);
    const receipt = receipts[0]!;
    expect(receipts).toEqual([receipt, receipt, receipt]);
    const expected = await root.query<{ expires_at: Date }>(
      "SELECT (($1::timestamptz AT TIME ZONE 'UTC') + INTERVAL '3 months') AT TIME ZONE 'UTC' AS expires_at",
      [receipt.startsAt],
    );
    expect(receipt.expiresAt).toBe(expected.rows[0]!.expires_at.toISOString());
    expect((await root.query('SELECT grant_id FROM member WHERE user_id=$1', [user.userId])).rows)
      .toEqual([{ grant_id: receipt.grantId }]);
    const membership = await api.inject({ url: '/api/v1/membership', headers: user.headers });
    expect(membership.json().data.membership)
      .toMatchObject({ levelCode: 'pro', status: 'active', expiresAt: receipt.expiresAt });
  });

  it('serializes two separately issued cards redeemed by the same account', async () => {
    const [user, first, second] = await Promise.all([account(), issuedCard(), issuedCard()]);
    await bind(user, first.deviceId);
    await bind(user, second.deviceId);
    const results = await Promise.all([redeem(user, first.code), redeem(user, second.code)]);
    expect(results.map(result => result.statusCode).sort()).toEqual([200, 409]);
    const accepted = results.find(result => result.statusCode === 200)!;
    const refused = results.find(result => result.statusCode === 409)!;
    const receipt = accepted.json<{ data: Receipt }>().data;
    expect(refused.json().error.code).toBe('RECORDER_MEMBERSHIP_CONFLICT');
    expect((await root.query('SELECT grant_id FROM member WHERE user_id=$1', [user.userId])).rows)
      .toEqual([{ grant_id: receipt.grantId }]);
    const codes = await root.query(
      'SELECT grant_id FROM recorder_redemption_codes WHERE device_id=ANY($1::text[])', [[first.deviceId, second.deviceId]],
    );
    expect(codes.rows).toEqual(expect.arrayContaining([{ grant_id: null }, { grant_id: receipt.grantId }]));
  });

  it.each(['pro', 'max', 'pilot_paid'])('keeps a valid %s membership and leaves the code unused on conflict', async level => {
    const [user, card] = await Promise.all([account(), issuedCard()]);
    await bind(user, card.deviceId);
    const expiry = level === 'pilot_paid' ? null : new Date(Date.UTC(new Date().getUTCFullYear() + 1, 1, 1));
    await root.query(`INSERT INTO account_memberships(membership_id,user_id,level_code,status,policy_version,source,expires_at)
      VALUES ($1,$2,$3,'active','credit-policy-v1','fixture',$4)`, [randomUUID(), user.userId, level, expiry]);
    const rejected = await redeem(user, card.code);
    expect(rejected.statusCode, rejected.body).toBe(409);
    expect(rejected.json().error.code).toBe('RECORDER_MEMBERSHIP_CONFLICT');
    expect((await root.query('SELECT grant_id FROM recorder_redemption_codes WHERE device_id=$1',
      [card.deviceId])).rows).toEqual([{ grant_id: null }]);
    expect((await root.query('SELECT grant_id FROM member WHERE user_id=$1', [user.userId])).rows).toEqual([]);
    expect((await root.query('SELECT level_code,expires_at FROM account_memberships WHERE user_id=$1',
      [user.userId])).rows).toEqual([{ level_code: level, expires_at: expiry }]);
  });

  it('lets an expired membership redeem and reports the new active entitlement', async () => {
    const [user, card] = await Promise.all([account(), issuedCard()]);
    await bind(user, card.deviceId);
    const oldExpiry = new Date('2020-01-01T00:00:00.000Z');
    await root.query(`INSERT INTO account_memberships(membership_id,user_id,level_code,status,policy_version,source,expires_at)
      VALUES ($1,$2,'pro','active','credit-policy-v1','fixture',$3)`, [randomUUID(), user.userId, oldExpiry]);
    const membership = () => api.inject({ url: '/api/v1/membership', headers: user.headers });
    expect((await membership()).json().data.membership).toMatchObject({ status: 'expired', expiresAt: oldExpiry.toISOString() });
    const accepted = await redeem(user, card.code);
    expect(accepted.statusCode, accepted.body).toBe(200);
    const receipt = accepted.json<{ data: Receipt }>().data;
    expect((await membership()).json().data.membership).toMatchObject({ status: 'active', expiresAt: receipt.expiresAt });
  });
});
