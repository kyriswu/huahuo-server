import { randomUUID } from 'node:crypto';
import { recorderMembershipSource, type BillingService } from '../billing/service.js';
import { assertScope, DomainError, transaction, type Scope } from '../identity/store.js';
import { requireActiveRecorderByDevice } from '../recorder-bindings/service.js';

interface RecordedGrant {
  grant_id: string;
  user_id: string;
  level_code: string;
  starts_at: Date;
  expires_at: Date;
}

function normalizeRedemptionCode(input: string) {
  const code = input.trim();
  if (!/^(?:1[0-9A-Za-z]{10}|1-[0-9A-Za-z]{5}-[0-9A-Za-z]{5})$/u.test(code)) {
    throw new DomainError(400, 'RECORDER_REDEMPTION_CODE_INVALID');
  }
  return code.replaceAll('-', '').toUpperCase();
}

const unavailable = () => new DomainError(404, 'RECORDER_REDEMPTION_UNAVAILABLE');
const receipt = ({ grant_id, level_code, starts_at, expires_at }: RecordedGrant) => ({
  grantId: grant_id, levelCode: level_code, startsAt: starts_at.toISOString(), expiresAt: expires_at.toISOString(),
});

export class RecorderMembershipRedemption {
  constructor(private readonly billing: BillingService) {}

  async redeem(scope: Scope, input: string) {
    const code = normalizeRedemptionCode(input);
    if (this.billing.config.billingMode === 'disabled') throw new DomainError(503, 'BILLING_NOT_CONFIGURED');

    return transaction(this.billing.pool, async tx => {
      await assertScope(tx, scope);
      const { rows: [match] } = await tx.query<{ device_id: string }>(
        'SELECT device_id FROM recorder_redemption_codes WHERE redemption_code=$1', [code]);
      if (!match) throw unavailable();

      // Acquire the binding lock before the code lock; unbinding must wait until the claim commits.
      try {
        await requireActiveRecorderByDevice(tx, scope.userId, match.device_id);
      } catch (error) {
        if (error instanceof DomainError && error.code === 'RECORDER_BINDING_NOT_FOUND') throw unavailable();
        throw error;
      }
      const { rows: [record] } = await tx.query<{ grant_id: string | null }>(`
        SELECT grant_id FROM recorder_redemption_codes WHERE device_id=$1 AND redemption_code=$2 FOR UPDATE`,
      [match.device_id, code]);
      if (!record) throw unavailable();
      if (record.grant_id) {
        const { rows: [prior] } = await tx.query<RecordedGrant>(
          'SELECT grant_id,user_id,level_code,starts_at,expires_at FROM member WHERE grant_id=$1 AND source_kind=$2',
          [record.grant_id, recorderMembershipSource]);
        if (!prior || prior.user_id !== scope.userId) throw new DomainError(409, 'RECORDER_REDEMPTION_USED');
        return receipt(prior);
      }

      const { levelCode, startsAt, expiresAt } = await this.billing.grantRecorderMembershipTx(tx, scope.userId);
      const grantId = randomUUID();
      const { rows: [grant] } = await tx.query<RecordedGrant>(`
        INSERT INTO member(grant_id,user_id,source_kind,level_code,starts_at,expires_at,created_at,updated_at)
        VALUES($1,$2,$3,$4,$5,$6,$5,$5) RETURNING grant_id,user_id,level_code,starts_at,expires_at`,
      [grantId, scope.userId, recorderMembershipSource, levelCode, startsAt, expiresAt]);
      const redeemed = await tx.query(`UPDATE recorder_redemption_codes SET grant_id=$2,updated_at=$3
        WHERE device_id=$1 AND grant_id IS NULL`, [match.device_id, grantId, startsAt]);
      if (redeemed.rowCount !== 1) throw new DomainError(409, 'RECORDER_REDEMPTION_USED');
      return receipt(grant!);
    });
  }
}
