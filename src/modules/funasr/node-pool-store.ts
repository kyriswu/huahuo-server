import type pg from 'pg';
import { AckNodePoolStore, type AckPoolIdentity } from '../processing-nodes/ack-pool-store.js';
import { acsRetryPendingSql, acsWaitingJobsSql } from './gpu-pool.js';

export type { AckNodePoolState as FunAsrNodePoolState } from '../processing-nodes/ack-pool-store.js';

export class FunAsrNodePoolStore extends AckNodePoolStore {
  constructor(pool: pg.Pool, identity: AckPoolIdentity, private readonly fallbackOnly = false,
    private readonly acsFallbackWaitMs?: number, readonly worldEnabled = false) {
    super(pool, identity);
  }

  async worldCounts(client: Pick<pg.PoolClient, 'query'> = this.pool, excludeArticle?: number) {
    if (!this.worldEnabled) return { active: 0, queued: 0 };
    const { rows } = await client.query<{ active: number; queued: number }>(`SELECT
      (count(*) FILTER (WHERE pending_plan #>> '{world_ack,active}'='true'))::int AS active,
      (count(*) FILTER (WHERE pending_plan #>> '{world_ack,active}'='false'))::int AS queued
      FROM public.world_ingest_items
      WHERE next_action NOT IN ('idle','blocked') AND revoked_at IS NULL
        AND lease_token IS NOT NULL AND lease_until>clock_timestamp() AND pending_plan ? 'world_ack'
        AND pending_plan #>> '{world_ack,pool}'=$1 AND pending_plan #>> '{world_ack,lease}'=lease_token::text
        AND article_id IS DISTINCT FROM $2::bigint`, [this.key, excludeArticle ?? null]);
    return rows[0]!;
  }

  async counts(client: Pick<pg.PoolClient, 'query'> = this.pool, excludeArticle?: number): Promise<{ active: number; queued: number }> {
    const { rows: [counts] } = await client.query<{ active: number; queued: number }>(`SELECT
      (count(*) FILTER (WHERE ack_pool_key=$1 AND (NOT $2 OR base_url IS NOT NULL)))::int AS active,
      (count(*) FILTER (WHERE base_url IS NULL AND (ack_pool_key IS NULL OR $2)))::int
        + CASE WHEN $3::int IS NOT NULL AND ${acsRetryPendingSql} THEN
          (EXISTS(SELECT 1 ${acsWaitingJobsSql}
            AND coalesce(j.gpu_recovered_at,t.created_at)+$3*interval '1 millisecond'>now()))::int
          ELSE 0 END AS queued
      FROM public.funasr_jobs WHERE finished_at IS NULL
        AND (ack_pool_key=$1 OR (NOT $2 AND ack_pool_key IS NULL AND base_url IS NULL
          AND allocation_id IS NULL AND gpu_waiting_at IS NULL))`,
    [this.key, this.fallbackOnly, this.acsFallbackWaitMs ?? null]);
    if (!this.worldEnabled) return counts!;
    const world = await this.worldCounts(client, excludeArticle);
    return { active: counts!.active + world.active, queued: counts!.queued + world.queued };
  }
}
