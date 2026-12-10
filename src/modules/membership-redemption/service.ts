import { randomUUID } from 'node:crypto';
import { recorderMembershipSource, type BillingService } from '../billing/service.js';
import { assertScope, DomainError, transaction, type Scope } from '../identity/store.js';
import { normalizeRedemptionCode } from './code-format.js';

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
  constructor(private readonly billing: BillingService) {}

  async redeem(scope: Scope, input: string) {
    const code = normalizeRedemptionCode(input);
    if (!code) throw new DomainError(400, 'RECORDER_REDEMPTION_CODE_INVALID');

    return transaction(this.billing.pool, async tx => {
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

      const { levelCode, startsAt, expiresAt } = await this.billing.grantRecorderMembershipTx(tx, scope.userId, record.grant_days);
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
}
