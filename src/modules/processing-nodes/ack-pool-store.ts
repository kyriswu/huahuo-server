import type pg from 'pg';
import type { AckNodePoolSize } from '../../integrations/funasr-compute/ack-node-pool.js';

export interface DocumentAckInstance {
  instanceId: string;
  nodeName: string;
}

export interface DocumentAckBinding extends DocumentAckInstance {
  podUid: string;
}

export function documentBindingAdmissible(binding?: DocumentAckBinding, removal?: readonly DocumentAckInstance[]) {
  return !removal?.length || Boolean(binding && !removal.some(target =>
    target.instanceId === binding.instanceId || target.nodeName === binding.nodeName));
}

export interface DocumentAckReadiness {
  endpointIds: string[];
  observedAt: Date;
  bindings?: Record<string, DocumentAckBinding>;
}

export interface AckNodePoolState {
  idleSince: Date | null;
  startedAt: Date | null;
  readyAt: Date | null;
  maxConcurrency: number | null;
  startupTimedOut: boolean;
  desiredOperation: AckNodePoolSize | null;
  documentReadiness?: DocumentAckReadiness;
  documentRemoval?: DocumentAckInstance[];
  operationAt: Date | null;
  operationAccepted: boolean;
}

export type AckWorkload = 'funasr' | 'document';

export interface AckPoolIdentity {
  regionId: string;
  clusterId: string;
  nodePoolId: string;
}

type SaveState = (state: AckNodePoolState) => Promise<void>;

export class AckNodePoolStore {
  readonly key: string;
  private readonly lockKey: string;

  constructor(protected readonly pool: pg.Pool, identity: AckPoolIdentity) {
    this.key = JSON.stringify([identity.regionId, identity.clusterId, identity.nodePoolId]);
    this.lockKey = `funasr-ack-node-pool:${this.key}`;
  }

  async read(client: Pick<pg.PoolClient, 'query'> = this.pool): Promise<AckNodePoolState> {
    const { rows: [row] } = await client.query<AckNodePoolState & {
      endpointIds: string[]; observedAt: Date | null; bindings: Record<string, DocumentAckBinding>; removal: DocumentAckInstance[];
    }>(
      `SELECT idle_since AS "idleSince", started_at AS "startedAt", ready_at AS "readyAt",
        max_concurrency AS "maxConcurrency", startup_timed_out AS "startupTimedOut",
        desired_operation AS "desiredOperation", operation_at AS "operationAt", operation_accepted AS "operationAccepted",
        document_ready_endpoints AS "endpointIds", document_observed_at AS "observedAt",
        document_ready_bindings AS bindings, document_removal_instances AS removal
      FROM public.funasr_ack_node_pools WHERE pool_key=$1`, [this.key]);
    if (!row) return {
      idleSince: null, startedAt: null, readyAt: null, maxConcurrency: null, startupTimedOut: false,
      desiredOperation: null, operationAt: null, operationAccepted: false,
    };
    const { endpointIds, observedAt, bindings, removal, ...state } = row;
    return { ...state, ...(observedAt ? { documentReadiness: { endpointIds, observedAt, bindings } } : {}),
      ...(removal.length ? { documentRemoval: removal } : {}) };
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

      await operation(await this.read(client), async next => {
        if (!acquired || discard) throw new Error('ACK_NODE_POOL_LOCK_LOST');
        await client.query(`INSERT INTO public.funasr_ack_node_pools
          (pool_key, idle_since, started_at, desired_operation, operation_at, operation_accepted,
           ready_at, max_concurrency, startup_timed_out, document_ready_endpoints, document_observed_at,
           document_ready_bindings, document_removal_instances)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
          ON CONFLICT (pool_key) DO UPDATE SET idle_since=EXCLUDED.idle_since, started_at=EXCLUDED.started_at,
            desired_operation=EXCLUDED.desired_operation, operation_at=EXCLUDED.operation_at, operation_accepted=EXCLUDED.operation_accepted,
            ready_at=EXCLUDED.ready_at, max_concurrency=EXCLUDED.max_concurrency, startup_timed_out=EXCLUDED.startup_timed_out,
            document_ready_endpoints=EXCLUDED.document_ready_endpoints, document_observed_at=EXCLUDED.document_observed_at,
            document_ready_bindings=EXCLUDED.document_ready_bindings, document_removal_instances=EXCLUDED.document_removal_instances`,
        [this.key, next.idleSince, next.startedAt, next.desiredOperation, next.operationAt, next.operationAccepted,
          next.readyAt, next.maxConcurrency, next.startupTimedOut,
          next.documentReadiness?.endpointIds ?? [], next.documentReadiness?.observedAt ?? null,
          JSON.stringify(next.documentReadiness?.bindings ?? {}), JSON.stringify(next.documentRemoval ?? [])]);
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
