import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { AppConfig } from '../../config/config.js';
import { lockMembershipTx, requireMembershipUser } from '../membership/account.js';
import { membershipGrantExpiry } from '../membership/membership-period.js';
import { assertScope, DomainError, transaction, type Scope } from '../identity/store.js';
import { normalizeRedemptionCode } from './code-format.js';

export const recorderMembershipSource = 'recorder_card_redemption';

interface RecordedGrant {
  grant_id: string;
  user_id: string;
  level_code: string;
  starts_at: Date;
  expires_at: Date;
}

const receipt = ({ grant_id, level_code, starts_at, expires_at }: RecordedGrant) => ({
  grantId: grant_id, levelCode: level_code, startsAt: starts_at.toISOString(), expiresAt: expires_at.toISOString(),
});

export class RecorderMembershipRedemption {
  constructor(private readonly pool: pg.Pool, private readonly config: Pick<AppConfig, 'billingPolicyVersion'>) {}

  async redeem(scope: Scope, input: string) {
    const code = normalizeRedemptionCode(input);
    if (!code) throw new DomainError(400, 'RECORDER_REDEMPTION_CODE_INVALID');

    return transaction(this.pool, async tx => {
      await assertScope(tx, scope);
      const { rows: [record] } = await tx.query<{ grant_id: string | null; grant_days: number }>(
        'SELECT grant_id, grant_days FROM redemption_codes WHERE redemption_code=$1 FOR UPDATE', [code]);
      if (!record) throw new DomainError(404, 'RECORDER_REDEMPTION_UNAVAILABLE');
      if (record.grant_id) {
        const { rows: [prior] } = await tx.query<RecordedGrant>(
          'SELECT grant_id,user_id,level_code,starts_at,expires_at FROM membership_grants WHERE grant_id=$1 AND source_kind=$2',
          [record.grant_id, recorderMembershipSource]);
        if (!prior || prior.user_id !== scope.userId) throw new DomainError(409, 'RECORDER_REDEMPTION_USED');
        return receipt(prior);
      }

      const { levelCode, startsAt, expiresAt } = await this.grantRecorderMembershipTx(tx, scope.userId, record.grant_days);
      const grantId = randomUUID();
      const { rows: [grant] } = await tx.query<RecordedGrant>(`
        INSERT INTO membership_grants(grant_id,user_id,source_kind,level_code,starts_at,expires_at,created_at,updated_at)
        VALUES($1,$2,$3,$4,$5,$6,$5,$5) RETURNING grant_id,user_id,level_code,starts_at,expires_at`,
      [grantId, scope.userId, recorderMembershipSource, levelCode, startsAt, expiresAt]);
      const redeemed = await tx.query(`UPDATE redemption_codes SET grant_id=$2,updated_at=$3
        WHERE redemption_code=$1 AND grant_id IS NULL`, [code, grantId, startsAt]);
      if (redeemed.rowCount !== 1) throw new DomainError(409, 'RECORDER_REDEMPTION_USED');
      return receipt(grant!);
    });
  }

  private async grantRecorderMembershipTx(tx: pg.PoolClient, userId: string, grantDays: number) {
    await requireMembershipUser(tx, userId);
    // policy_version is required on new rows. Never validate a billing policy or overwrite an existing one for a gift.
    const { row } = await lockMembershipTx(tx, userId, this.config.billingPolicyVersion);
    const { rows: [period] } = await tx.query<{ starts_at: Date }>(
      "SELECT date_trunc('milliseconds', clock_timestamp()) AS starts_at");
    const { starts_at: startsAt } = period!;
    const expiresAt = membershipGrantExpiry(startsAt, grantDays);
    if (!expiresAt) throw new DomainError(503, 'MEMBERSHIP_GRANT_UNAVAILABLE');
    const active = row.status === 'active' || row.status === 'grace_period';
    const hasOtherMembership = row.level_code !== 'free' && (
      row.status === 'pending'
      || (active && (row.expires_at === null || row.expires_at > startsAt))
      || (row.status === 'cancelled' && row.expires_at !== null && row.expires_at > startsAt)
    );
    if (hasOtherMembership) throw new DomainError(409, 'RECORDER_MEMBERSHIP_CONFLICT');
    const levelCode = 'pro';
    await tx.query(`UPDATE account_memberships SET level_code=$2,status='active',
      source=$3,expires_at=$4,updated_at=$5 WHERE user_id=$1`,
    [userId, levelCode, recorderMembershipSource, expiresAt, startsAt]);
    return { levelCode, startsAt, expiresAt };
  }
}
