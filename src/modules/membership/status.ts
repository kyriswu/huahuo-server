import type pg from 'pg';
import { assertScope, transaction, type Scope } from '../identity/store.js';
import { type MembershipStatusRow, membershipRow } from './account.js';

export function membershipStatus(pool: pg.Pool, scope: Scope) {
  return transaction(pool, async tx => {
    await assertScope(tx, scope);
    const { rows: [row] } = await tx.query<MembershipStatusRow>(
      'SELECT membership_id, level_code, status, expires_at FROM account_memberships WHERE user_id=$1', [scope.userId]);
    return { membership: row ? membershipRow(row) : {
      membershipId: null, levelCode: 'free', status: 'active', expiresAt: null,
    } };
  });
}
