import { EventEmitter } from 'node:events';
import type pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { transaction } from '../../src/modules/identity/store.js';
import { normalizeRedemptionCode, redemptionCodeAlphabet } from '../../src/modules/membership-redemption/code-format.js';
import { issueRecorderRedemptionCodes } from '../../src/modules/membership-redemption/issuance.js';

const sampleCode = '7KF2D9C4RX8Q';

function stubIssueDatabase(conflict: (attempt: number) => boolean) {
  let attempts = 0;
  const query = vi.fn(async (sql: string, params?: [string[], number]) => {
    if (!sql.startsWith('INSERT')) return { rows: [] };
    attempts++;
    if (conflict(attempts)) return { rows: [] };
    const [codes, grantDays] = params!;
    return { rows: codes.map(redemptionCode => ({ redemption_code: redemptionCode, grant_days: grantDays })) };
  });
  const client = Object.assign(new EventEmitter(), { query, release: vi.fn() });
  const pool = { connect: vi.fn(async () => client) } as unknown as pg.Pool;
  return { pool, query, tx: client as unknown as pg.PoolClient };
}

describe('recorder redemption code issuance', () => {
  it('normalizes only the new ASCII format', () => {
    expect(normalizeRedemptionCode(' ' + sampleCode.toLowerCase() + ' ')).toBe(sampleCode);
    for (const invalid of ['1-7KF2D-9C4RX', '7KF2D9C4RX8O', '7KF2D9C4RX8K', '7KF2D9C4RX8ſ', '7KF2D9C4RX8', '７KF2D9C4RX8Q']) {
      expect(normalizeRedemptionCode(invalid)).toBeUndefined();
    }
  });

  it('generates replacements for collided codes and commits the filled batch', async () => {
    const { pool, query } = stubIssueDatabase(attempt => attempt === 1);
    const cards = await transaction(pool, tx => issueRecorderRedemptionCodes(tx, 4, 7));
    expect(cards).toHaveLength(4);
    expect(new Set(cards.map(card => card.redemption_code)).size).toBe(4);
    expect(cards.every(card => card.grant_days === 7 && [...card.redemption_code].every(char => redemptionCodeAlphabet.includes(char))
      && card.redemption_code.length === 12)).toBe(true);
    const inserts = query.mock.calls.filter(([sql]) => sql.startsWith('INSERT'));
    expect(inserts).toHaveLength(2);
    expect(inserts[0]?.[0]).toContain('ON CONFLICT (redemption_code) DO NOTHING');
    expect(query.mock.calls.at(-1)?.[0]).toBe('COMMIT');
  });

  it('rolls back when a batch cannot be filled after repeated collisions', async () => {
    const { pool, query } = stubIssueDatabase(() => true);
    await expect(transaction(pool, tx => issueRecorderRedemptionCodes(tx, 1, 7))).rejects.toThrow('REDEMPTION_ISSUE_UNAVAILABLE');
    expect(query.mock.calls.at(-1)?.[0]).toBe('ROLLBACK');
  });

  it('rejects an invalid quantity or duration before writing codes', async () => {
    const { tx, query } = stubIssueDatabase(() => false);
    await expect(issueRecorderRedemptionCodes(tx, 0, 7)).rejects.toThrow('INVALID_COUNT');
    for (const days of [0, -7, 1.5, Infinity, 2_147_483_647]) {
      await expect(issueRecorderRedemptionCodes(tx, 1, days)).rejects.toThrow('INVALID_GRANT_DAYS');
    }
    expect(query).not.toHaveBeenCalled();
  });
});
