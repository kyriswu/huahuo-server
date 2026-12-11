import { randomInt } from 'node:crypto';
import type pg from 'pg';
import { membershipGrantExpiry } from '../membership/membership-period.js';
import { DomainError } from '../identity/store.js';
import { redemptionCodeAlphabet, redemptionCodeLength } from './code-format.js';

export const maxRedemptionIssueCount = 10_000;
const maxCollisionAttempts = 8;

function generateCode(): string {
  return Array.from({ length: redemptionCodeLength }, () => redemptionCodeAlphabet.charAt(randomInt(redemptionCodeAlphabet.length))).join('');
}

interface PrintableCode {
  redemption_code: string;
  grant_days: number;
}

async function insertCodes(tx: pg.PoolClient, codes: string[], grantDays: number) {
  const { rows } = await tx.query<PrintableCode>(`INSERT INTO redemption_codes(redemption_code,grant_days)
    SELECT incoming.code,$2 FROM unnest($1::text[]) AS incoming(code)
    ORDER BY incoming.code
    ON CONFLICT (redemption_code) DO NOTHING
    RETURNING redemption_code,grant_days`, [codes, grantDays]);
  return rows;
}

export async function issueRecorderRedemptionCodes(tx: pg.PoolClient, count: number, grantDays: number) {
  if (!Number.isInteger(count) || count < 1 || count > maxRedemptionIssueCount) {
    throw new DomainError(400, 'REDEMPTION_ISSUE_INVALID_COUNT');
  }
  if (!membershipGrantExpiry(new Date(), grantDays)) {
    throw new DomainError(400, 'REDEMPTION_ISSUE_INVALID_GRANT_DAYS');
  }
  const cards: PrintableCode[] = [];
  for (let attempt = 0; cards.length < count && attempt < maxCollisionAttempts; attempt++) {
    const candidates = new Set(Array.from({ length: count - cards.length }, generateCode));
    cards.push(...await insertCodes(tx, [...candidates], grantDays));
  }
  if (cards.length !== count) throw new DomainError(503, 'REDEMPTION_ISSUE_UNAVAILABLE');
  return cards;
}
