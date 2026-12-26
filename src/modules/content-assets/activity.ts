import { Type, type Static } from '@sinclair/typebox';
import type pg from 'pg';
import { sourceKinds } from '../../contracts/asset-source.js';
import { validateTimeZone } from '../identity/service.js';
import { assertScope, DomainError, transaction, type Scope } from '../identity/store.js';
import { Strict } from '../identity/schemas.js';

export const activityWindow = Type.Object({
  days: Type.Integer({ minimum: 1, maximum: 62 }),
  offsetDays: Type.Optional(Type.Integer({ minimum: 0, maximum: 61 })),
}, Strict);
export type ActivityWindow = Static<typeof activityWindow>;

type ActivityRow = { date: string; assetKind: string; sourceKind: string; count: number };

export async function readAssetActivity(pool: pg.Pool, scope: Scope, input: ActivityWindow, disconnect: AbortSignal) {
  const { days, offsetDays = 0 } = input;
  if (days + offsetDays > 62) throw new DomainError(400, 'ASSET_ACTIVITY_WINDOW_INVALID');
  const timeout = AbortSignal.timeout(3000);
  const signal = AbortSignal.any([timeout, disconnect]);
  const deadline = performance.now() + 3000;
  try {
    return await transaction(pool, async tx => {
      await assertScope(tx, scope);
      signal.throwIfAborted();
      const { rows: [account] } = await tx.query<{ time_zone: string }>(
        'SELECT time_zone FROM users WHERE id=$1', [scope.userId]);
      const timeZone = validateTimeZone(account!.time_zone);
      // Resolve both midnights independently. A local calendar day can span 23 or 25 hours.
      const { rows: [window] } = await tx.query<{ fromDate: string; toDateExclusive: string; asOf: Date }>(`
        SELECT (today-$2::int-$3::int)::text AS "fromDate",
               (today-$2::int)::text AS "toDateExclusive", transaction_timestamp() AS "asOf"
        FROM (SELECT (transaction_timestamp() AT TIME ZONE $1)::date AS today) local_clock`,
        [timeZone, offsetDays, days]);
      signal.throwIfAborted();
      const { fromDate, toDateExclusive, asOf } = window!;
      const { rows } = await tx.query<ActivityRow>(`
        SELECT (created_at AT TIME ZONE $2)::date::text AS date,
               asset_kind AS "assetKind", source_kind AS "sourceKind", count(*)::int AS count
        FROM content_assets
        WHERE user_id=$1 AND state='active' AND NOT default_asset_unedited
          AND source_kind = ANY($5::text[])
          AND created_at >= ($3::date::timestamp AT TIME ZONE $2)
          AND created_at < ($4::date::timestamp AT TIME ZONE $2)
        GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`,
        [scope.userId, timeZone, fromDate, toDateExclusive, sourceKinds.map(({ source }) => source)]);
      signal.throwIfAborted();
      for (const row of rows) {
        if (!sourceKinds.some(s => s.source === row.sourceKind && s.kind.some(kind => kind === row.assetKind)))
          throw new DomainError(503, 'ASSET_ACTIVITY_SOURCE_INVALID');
      }
      return { fromDate, toDateExclusive, timeZone, asOf: asOf.toISOString(), complete: true, rows };
    }, { signal, remainingMs: () => Math.ceil(deadline - performance.now()) });
  } catch (error) {
    if (!disconnect.aborted && (timeout.aborted || (error as { code?: string }).code === '57014'))
      throw new DomainError(503, 'ASSET_ACTIVITY_UNAVAILABLE');
    throw error;
  }
}
