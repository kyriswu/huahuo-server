import type pg from 'pg';

export interface FunAsrNodePoolState {
  idleSince: Date | null;
  startedAt: Date | null;
  readyAt: Date | null;
  maxConcurrency: number | null;
  startupTimedOut: boolean;
  desiredOperation: 0 | 1 | null;
  operationAt: Date | null;
  operationAccepted: boolean;
}

interface PoolIdentity {
  regionId: string;
  clusterId: string;
  nodePoolId: string;
}

type SaveState = (state: FunAsrNodePoolState) => Promise<void>;

export class FunAsrNodePoolStore {
  readonly key: string;
  private readonly lockKey: string;

  constructor(private readonly pool: pg.Pool, identity: PoolIdentity) {
    this.key = JSON.stringify([identity.regionId, identity.clusterId, identity.nodePoolId]);
    this.lockKey = `funasr-ack-node-pool:${this.key}`;
  }

  async read(client: Pick<pg.PoolClient, 'query'> = this.pool): Promise<FunAsrNodePoolState> {
    const { rows: [state] } = await client.query<FunAsrNodePoolState>(`SELECT idle_since AS "idleSince",
      started_at AS "startedAt", ready_at AS "readyAt", max_concurrency AS "maxConcurrency", startup_timed_out AS "startupTimedOut",
      desired_operation AS "desiredOperation", operation_at AS "operationAt", operation_accepted AS "operationAccepted"
      FROM public.funasr_ack_node_pools WHERE pool_key=$1`, [this.key]);
    return state ?? {
      idleSince: null, startedAt: null, readyAt: null, maxConcurrency: null, startupTimedOut: false,
      desiredOperation: null, operationAt: null, operationAccepted: false,
    };
  }

  async counts(client: Pick<pg.PoolClient, 'query'> = this.pool): Promise<{ active: number; queued: number }> {
    const { rows: [counts] } = await client.query<{ active: number; queued: number }>(`SELECT
      (count(*) FILTER (WHERE ack_pool_key=$1))::int AS active,
      (count(*) FILTER (WHERE ack_pool_key IS NULL))::int AS queued
      FROM public.funasr_jobs WHERE finished_at IS NULL
        AND (ack_pool_key=$1 OR (ack_pool_key IS NULL AND base_url IS NULL AND allocation_id IS NULL))`, [this.key]);
    return counts!;
  }

  async tryLockTransaction(client: pg.PoolClient): Promise<boolean> {
    const lock = await client.query<{ acquired: boolean }>('SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS acquired', [this.lockKey]);
    return lock.rows[0]?.acquired === true;
  }

  async markBusy(client: pg.PoolClient): Promise<void> {
    await client.query('UPDATE public.funasr_ack_node_pools SET idle_since=NULL WHERE pool_key=$1 AND idle_since IS NOT NULL', [this.key]);
  }

  /** Hold one lock per pool across cloud I/O. Each state write commits immediately. */
  async withLock(operation: (state: FunAsrNodePoolState, save: SaveState, client: pg.PoolClient) => Promise<void>): Promise<boolean> {
    const client = await this.pool.connect();
    let acquired = false;
    let lockObserved = false;
    let discard = false;
    // pg-pool removes its idle error listener on checkout, including while awaiting cloud I/O.
    const onError = () => { discard = true; };
    client.on('error', onError);
    try {
      const lock = await client.query<{ acquired: boolean }>('SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS acquired', [this.lockKey]);
      acquired = lock.rows[0]?.acquired === true;
      lockObserved = true;
      if (!acquired) return false;

      await operation(await this.read(client), async next => {
        if (!acquired || discard) throw new Error('FUNASR_ACK_NODE_POOL_LOCK_LOST');
        await client.query(`INSERT INTO public.funasr_ack_node_pools
          (pool_key, idle_since, started_at, ready_at, max_concurrency, startup_timed_out, desired_operation, operation_at, operation_accepted)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
          ON CONFLICT (pool_key) DO UPDATE SET idle_since=EXCLUDED.idle_since, started_at=EXCLUDED.started_at,
            ready_at=EXCLUDED.ready_at, max_concurrency=EXCLUDED.max_concurrency, startup_timed_out=EXCLUDED.startup_timed_out,
            desired_operation=EXCLUDED.desired_operation, operation_at=EXCLUDED.operation_at, operation_accepted=EXCLUDED.operation_accepted`,
        [this.key, next.idleSince, next.startedAt, next.readyAt, next.maxConcurrency, next.startupTimedOut,
          next.desiredOperation, next.operationAt, next.operationAccepted]);
      }, client);
      if (discard) throw new Error('FUNASR_ACK_NODE_POOL_LOCK_LOST');
      return true;
    } finally {
      if (acquired && !discard) {
        acquired = false;
        try {
          const unlock = await client.query<{ released: boolean }>('SELECT pg_advisory_unlock(hashtextextended($1, 0)) AS released', [this.lockKey]);
          discard = unlock.rows[0]?.released !== true;
        } catch { discard = true; }
      }
      // A client-side timeout can hide a successful acquisition. Closing the session releases any such lock.
      client.release(discard || !lockObserved);
      client.off('error', onError);
    }
  }
}
