import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../../src/db/migrate.js';
import { generateRecorderRedemptionCode, issueRecorderRedemptionCodes } from '../../src/modules/membership-redemption/issuance.js';
import { poolFor } from '../../src/plugins/dependencies.js';
import { loadTestConfig } from '../sms-fixture.js';
import { insertFixtureUser } from './jwt-fixture.js';

const migrationUrl = process.env.TEST_DATABASE_MIGRATION_URL;
if (!migrationUrl || !/^huahuo_test_/.test(new URL(migrationUrl).pathname.slice(1))) {
  throw new Error('REAL_ISOLATED_TEST_DATABASE_REQUIRED: run scripts/integration.mjs');
}
const config = loadTestConfig('migrate', { ...process.env, DATABASE_URL: migrationUrl });
const pool = poolFor(config);
const key = Buffer.from('2b7e151628aed2a6abf7158809cf4f3c', 'hex');
const otherKey = Buffer.from('f3c04f3c28aed2a6abf7158809cf4f3c', 'hex');
const sn = () => randomBytes(5).toString('hex').toUpperCase();

async function registered(deviceId: string) {
  return (await pool.query<{ redemption_code: string; grant_id: string | null; created_at: Date; updated_at: Date }>(
    'SELECT redemption_code, grant_id, created_at, updated_at FROM recorder_redemption_codes WHERE device_id=$1',
    [deviceId],
  )).rows[0];
}

describe('recorder code issuance against isolated PostgreSQL', () => {
  beforeAll(async () => { await migrate(config); });
  afterAll(async () => { await pool.end(); });

  it('commits new issuance, reuses the existing code, and excludes a redeemed device from printing', async () => {
    const deviceId = sn();
    const cards = await issueRecorderRedemptionCodes(pool, [deviceId], key);
    expect(cards).toEqual([{ deviceId, printCode: expect.stringMatching(/^1-[0-9A-Z]{5}-[0-9A-Z]{5}$/) }]);
    const original = await registered(deviceId);
    expect(original).toEqual({
      redemption_code: generateRecorderRedemptionCode(deviceId, key),
      grant_id: null, created_at: expect.any(Date), updated_at: expect.any(Date),
    });
    await expect(issueRecorderRedemptionCodes(pool, [deviceId], key)).resolves.toEqual(cards);
    expect(await registered(deviceId)).toEqual(original);

    const grantId = randomUUID();
    const userId = await insertFixtureUser(pool);
    await pool.query(`INSERT INTO member(grant_id,user_id,source_kind,level_code,starts_at,expires_at)
      VALUES ($1,$2,'recorder_card_redemption','pro',now(),now() + INTERVAL '3 months')`, [grantId, userId]);
    await pool.query('UPDATE recorder_redemption_codes SET grant_id=$1,updated_at=now() WHERE device_id=$2', [grantId, deviceId]);
    const redeemed = await registered(deviceId);
    await expect(issueRecorderRedemptionCodes(pool, [deviceId], key)).resolves.toEqual([]);
    expect(await registered(deviceId)).toEqual(redeemed);
  });

  it('rolls back every new registration when a previously issued device conflicts', async () => {
    const existing = sn();
    const unissued = sn();
    await issueRecorderRedemptionCodes(pool, [existing], key);
    const original = await registered(existing);

    await expect(issueRecorderRedemptionCodes(pool, [existing, unissued], otherKey))
      .rejects.toThrow('RECORDER_REDEMPTION_ISSUE_CONFLICT');
    expect(await registered(existing)).toEqual(original);
    expect(await registered(unissued)).toBeUndefined();
  });

  it('reports only the safe CLI error code for a database code collision', async () => {
    const existing = sn();
    const unissued = sn();
    const otherDeviceCode = generateRecorderRedemptionCode(unissued, key);
    await pool.query('INSERT INTO recorder_redemption_codes(device_id, redemption_code) VALUES ($1,$2)', [existing, otherDeviceCode]);

    const result = spawnSync(process.execPath, [
      '--disable-warning=DEP0205', '--import', 'tsx', 'src/entrypoints/recorder-redemption-issue.ts',
    ], {
      input: unissued + '\n',
      encoding: 'utf8',
      timeout: 5000,
      env: {
        APP_ENV: 'test', DATABASE_SSL_MODE: 'disable', DATABASE_URL: migrationUrl,
        RECORDER_REDEMPTION_FF1_KEY_HEX: key.toString('hex'),
      },
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr.trim()).toBe('RECORDER_REDEMPTION_ISSUE_CONFLICT');
    expect(await registered(unissued)).toBeUndefined();
  });
});
