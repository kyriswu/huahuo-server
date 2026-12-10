import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { idempotent } from '../../lib/idempotency.js';
import { assertSuperadmin, type AdminScope } from '../admin/service.js';
import { transaction } from '../identity/store.js';
import { issueRecorderRedemptionCodes } from './issuance.js';

interface ListRow {
  redemption_code: string;
  grant_days: number;
  redeemed: boolean;
  created_at: Date;
}

export class AdminRedemptionCodes {
  constructor(private readonly pool: pg.Pool, private readonly secret: string) {}

  async list(scope: AdminScope, page: number, pageSize: number) {
    return transaction(this.pool, async tx => {
      await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      await assertSuperadmin(tx, scope);
      const count = await tx.query<{ total: string }>('SELECT count(redemption_code) AS total FROM redemption_codes');
      const { rows } = await tx.query<ListRow>(`SELECT redemption_code,grant_days,grant_id IS NOT NULL AS redeemed,created_at
        FROM redemption_codes ORDER BY created_at DESC,redemption_code DESC LIMIT $1 OFFSET $2`,
      [pageSize, (page - 1) * pageSize]);
      return {
        items: rows.map(row => ({
          redemptionCode: row.redemption_code,
          grantDays: row.grant_days,
          redeemed: row.redeemed,
          createdAt: row.created_at.toISOString(),
        })),
        total: Number(count.rows[0]!.total),
        page,
        pageSize,
      };
    });
  }

  async generate(scope: AdminScope, input: { count: number; grantDays: number }, key: string, traceId: string) {
    return transaction(this.pool, async tx => {
      await assertSuperadmin(tx, scope);
      return idempotent(tx, this.secret, scope.adminId, 'redemption-code.generate', key, input, async () => {
        const cards = await issueRecorderRedemptionCodes(tx, input.count, input.grantDays);
        await tx.query(`INSERT INTO admin_audit_events(id,admin_id,action,reason,trace_id)
          VALUES($1,$2,'redemption-code.generate',$3,$4)`,
        [randomUUID(), scope.adminId, JSON.stringify(input), traceId]);
        return { count: cards.length };
      });
    });
  }
}
