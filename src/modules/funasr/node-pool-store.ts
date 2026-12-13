import type pg from 'pg';
import { AckNodePoolStore, type AckPoolIdentity } from '../processing-nodes/ack-pool-store.js';

export type { AckNodePoolState as FunAsrNodePoolState } from '../processing-nodes/ack-pool-store.js';

export class FunAsrNodePoolStore extends AckNodePoolStore {
  constructor(pool: pg.Pool, identity: AckPoolIdentity, private readonly fallbackOnly = false) {
    super(pool, identity, 'funasr');
  }

  async counts(client: Pick<pg.PoolClient, 'query'> = this.pool): Promise<{ active: number; queued: number }> {
    const { rows: [counts] } = await client.query<{ active: number; queued: number }>(`SELECT
      (count(*) FILTER (WHERE ack_pool_key=$1 AND (NOT $2 OR base_url IS NOT NULL)))::int AS active,
      (count(*) FILTER (WHERE base_url IS NULL AND (ack_pool_key IS NULL OR $2)))::int AS queued
      FROM public.funasr_jobs WHERE finished_at IS NULL
        AND (ack_pool_key=$1 OR (NOT $2 AND ack_pool_key IS NULL AND base_url IS NULL
          AND allocation_id IS NULL AND gpu_waiting_at IS NULL))`,
    [this.key, this.fallbackOnly]);
    return counts!;
  }
}
