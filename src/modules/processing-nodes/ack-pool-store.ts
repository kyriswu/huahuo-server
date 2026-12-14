import type pg from 'pg';

export interface AckNodePoolState {
  idleSince: Date | null;
  startedAt: Date | null;
  readyAt: Date | null;
  maxConcurrency: number | null;
  startupTimedOut: boolean;
  desiredOperation: 0 | 1 | null;
  operationAt: Date | null;
  operationAccepted: boolean;
}

export type AckWorkload = 'funasr' | 'document';

export interface AckPoolIdentity {
  regionId: string;
  clusterId: string;
  nodePoolId: string;
}

export type AckWorkloadReadiness = Pick<AckNodePoolState, 'readyAt' | 'maxConcurrency' | 'startupTimedOut'>;
type SaveState = (state: AckNodePoolState, peer?: AckWorkloadReadiness) => Promise<void>;

const probeColumns = {
  funasr: { ready: 'ready_at', capacity: 'max_concurrency', timeout: 'startup_timed_out' },
  document: { ready: 'document_ready_at', capacity: 'document_max_concurrency', timeout: 'document_startup_timed_out' },
} as const;

export class AckNodePoolStore {
  readonly key: string;
  private readonly lockKey: string;
  private readonly probe: typeof probeColumns[AckWorkload];
  private readonly peerProbe: typeof probeColumns[AckWorkload];

  constructor(protected readonly pool: pg.Pool, identity: AckPoolIdentity,
    readonly workload: AckWorkload) {
    this.key = JSON.stringify([identity.regionId, identity.clusterId, identity.nodePoolId]);
    // Keep the deployed advisory key so a rolling upgrade still has one owner per pool.
    this.lockKey = `funasr-ack-node-pool:${this.key}`;
    this.probe = probeColumns[workload];
    this.peerProbe = probeColumns[workload === 'document' ? 'funasr' : 'document'];
  }

  async read(client: Pick<pg.PoolClient, 'query'> = this.pool): Promise<AckNodePoolState> {
    const { rows: [state] } = await client.query<AckNodePoolState>(`SELECT idle_since AS "idleSince",
      started_at AS "startedAt", ${this.probe.ready} AS "readyAt", ${this.probe.capacity} AS "maxConcurrency", ${this.probe.timeout} AS "startupTimedOut",
      desired_operation AS "desiredOperation", operation_at AS "operationAt", operation_accepted AS "operationAccepted"
      FROM public.funasr_ack_node_pools WHERE pool_key=$1`, [this.key]);
    return state ?? {
      idleSince: null, startedAt: null, readyAt: null, maxConcurrency: null, startupTimedOut: false,
      desiredOperation: null, operationAt: null, operationAccepted: false,
    };
  }

  async tryLockTransaction(client: pg.PoolClient): Promise<boolean> {
    const lock = await client.query<{ acquired: boolean }>('SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS acquired', [this.lockKey]);
    return lock.rows[0]?.acquired === true;
  }

  async markBusy(client: pg.PoolClient): Promise<void> {
    await client.query(`UPDATE public.funasr_ack_node_pools SET idle_since=NULL WHERE pool_key=$1 AND idle_since IS NOT NULL`, [this.key]);
  }

  /** Hold one lock per pool across cloud I/O. Each state write commits immediately. */
  async withLock(operation: (state: AckNodePoolState, save: SaveState, client: pg.PoolClient) => Promise<void>): Promise<boolean> {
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

      await operation(await this.read(client), async (next, peer) => {
        if (!acquired || discard) throw new Error('FUNASR_ACK_NODE_POOL_LOCK_LOST');
        const probe = this.probe;
        const other = this.peerProbe;
        const closed = next.desiredOperation !== null || !next.startedAt;
        const writePeer = !!peer || closed;
        // Persist both admission gates with the resize intent before the cloud call.
        // An ordinary single-workload observation only changes its own probe.
        const updatePeer = writePeer ? `, ${other.ready}=EXCLUDED.${other.ready},
          ${other.capacity}=EXCLUDED.${other.capacity}, ${other.timeout}=EXCLUDED.${other.timeout}` : '';
        await client.query(`INSERT INTO public.funasr_ack_node_pools
          (pool_key, idle_since, started_at, desired_operation, operation_at, operation_accepted,
           ${probe.ready}, ${probe.capacity}, ${probe.timeout}, ${other.ready}, ${other.capacity}, ${other.timeout})
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
          ON CONFLICT (pool_key) DO UPDATE SET idle_since=EXCLUDED.idle_since, started_at=EXCLUDED.started_at,
            desired_operation=EXCLUDED.desired_operation, operation_at=EXCLUDED.operation_at, operation_accepted=EXCLUDED.operation_accepted,
            ${probe.ready}=EXCLUDED.${probe.ready}, ${probe.capacity}=EXCLUDED.${probe.capacity},
            ${probe.timeout}=EXCLUDED.${probe.timeout}${updatePeer}`,
        [this.key, next.idleSince, next.startedAt, next.desiredOperation, next.operationAt, next.operationAccepted,
          closed ? null : next.readyAt, closed ? null : next.maxConcurrency, next.startupTimedOut,
          closed ? null : peer?.readyAt, closed ? null : peer?.maxConcurrency, peer?.startupTimedOut ?? false]);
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
