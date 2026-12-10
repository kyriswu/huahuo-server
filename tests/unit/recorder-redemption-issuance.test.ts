import { EventEmitter } from 'node:events';
import { FF1 } from '@noble/ciphers/ff1.js';
import type pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import {
  generateRecorderRedemptionCode, issueRecorderRedemptionCodes, parseRecorderIssuanceDevices,
} from '../../src/modules/membership-redemption/issuance.js';

const sampleKey = Buffer.from('2b7e151628aed2a6abf7158809cf4f3c', 'hex');
const sampleSn = '0A7K9M2XQ4';
const sampleCode = '1TNBSEGEV90';

function stubIssueDatabase(rows: object[]) {
  const query = vi.fn<(sql: string, args?: unknown[]) => Promise<{ rows: object[] }>>(
    async sql => ({ rows: sql.startsWith('SELECT device_id') ? rows : [] }),
  );
  const release = vi.fn();
  const client = Object.assign(new EventEmitter(), { query, release });
  const pool = { connect: async () => client } as unknown as pg.Pool;
  return { pool, query };
}

describe('recorder redemption V1 issuance', () => {
  it('uses an FF1 implementation that agrees with the NIST radix-36 AES-128 sample', () => {
    // NIST FF1 samples, sample 3.
    const tweak = Buffer.from('7777pqrs777', 'ascii');
    const input = Array.from({ length: 19 }, (_value, index) => index);
    expect(FF1(36, sampleKey, tweak).encrypt(input)).toEqual([
      10, 9, 29, 31, 4, 0, 22, 21, 21, 9, 20, 13, 30, 5, 0, 9, 14, 30, 22,
    ]);
    expect(generateRecorderRedemptionCode(sampleSn, sampleKey)).toBe(sampleCode);
    expect(() => generateRecorderRedemptionCode(sampleSn, new Uint8Array(32))).toThrow('INVALID_KEY');
  });

  it('keeps leading zeroes, de-duplicates input and rejects invalid serials before writing', () => {
    expect(parseRecorderIssuanceDevices(`${sampleSn}\r\n0000000001\r\n${sampleSn}\r\n`)).toEqual([sampleSn, '0000000001']);
    expect(() => parseRecorderIssuanceDevices(`${sampleSn}\nshort\n`)).toThrow('INVALID_SN_LIST');
    expect(() => generateRecorderRedemptionCode(`${sampleSn}\n`, sampleKey)).toThrow('INVALID_SN_LIST');
  });

  it('exports printable codes after a committed registration and skips already redeemed rows', async () => {
    const redeemedSn = '0000000001';
    const { pool, query } = stubIssueDatabase([
      { device_id: redeemedSn, redemption_code: generateRecorderRedemptionCode(redeemedSn, sampleKey), grant_id: 'used' },
      { device_id: sampleSn, redemption_code: sampleCode, grant_id: null },
    ]);
    await expect(issueRecorderRedemptionCodes(pool, [sampleSn, redeemedSn], sampleKey))
      .resolves.toEqual([{ deviceId: sampleSn, printCode: '1-TNBSE-GEV90' }]);
    expect(query.mock.calls[1]?.[0]).toContain('ON CONFLICT (device_id) DO NOTHING');
    expect(query.mock.calls[1]?.[1]).toEqual([[sampleSn, redeemedSn], [sampleCode, generateRecorderRedemptionCode(redeemedSn, sampleKey)]]);
    expect(query.mock.calls.at(-1)?.[0]).toBe('COMMIT');
  });

  it('rolls back the batch on an existing mismatched code', async () => {
    const { pool, query } = stubIssueDatabase([
      { device_id: sampleSn, redemption_code: '10000000000', grant_id: null },
    ]);
    await expect(issueRecorderRedemptionCodes(pool, [sampleSn], sampleKey)).rejects.toThrow('RECORDER_REDEMPTION_ISSUE_CONFLICT');
    expect(query.mock.calls.at(-1)?.[0]).toBe('ROLLBACK');
  });
});
