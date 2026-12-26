import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { DomainError } from '../identity/store.js';

export interface MembershipStatusRow {
  membership_id: string;
  level_code: 'free' | 'pilot_paid' | 'pro' | 'max';
  status: 'pending' | 'active' | 'grace_period' | 'cancelled' | 'expired' | 'refunded' | 'revoked';
  expires_at: Date | null;
}

export interface AccountMembership extends MembershipStatusRow {
  source: string;
  policy_version: string;
}

export async function requireMembershipUser(tx: pg.PoolClient, userId: string) {
  const user = await tx.query("SELECT id FROM users WHERE id=$1 AND status='active' FOR SHARE", [userId]);
  if (!user.rowCount) throw new DomainError(404, 'USER_NOT_FOUND');
}

// Both credit initialization and gift redemption serialize on the same account row.
export async function lockMembershipTx(tx: pg.PoolClient, userId: string, policyVersion: string) {
  const inserted = await tx.query(`INSERT INTO account_memberships(membership_id,user_id,level_code,status,policy_version,source)
    VALUES($1,$2,'free','active',$3,'development_fixture') ON CONFLICT(user_id) DO NOTHING`,
    [randomUUID(), userId, policyVersion]);
  const { rows: [row] } = await tx.query<AccountMembership>(
    'SELECT * FROM account_memberships WHERE user_id=$1 FOR UPDATE', [userId]);
  return { row: row!, inserted: inserted.rowCount === 1 };
}

export function membershipRow(row: MembershipStatusRow) {
  const expiresAt = row.expires_at?.toISOString() ?? null;
  const status = (row.status === 'active' || row.status === 'grace_period') && row.expires_at && row.expires_at.getTime() <= Date.now()
    ? 'expired' : row.status;
  return { membershipId: row.membership_id, levelCode: row.level_code, status, expiresAt };
}
