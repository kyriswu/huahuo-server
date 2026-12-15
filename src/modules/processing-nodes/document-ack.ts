import type pg from 'pg';
import type { AppConfig } from '../../config/config.js';
import type { DocumentAckConfig } from '../../config/document-ack.js';
import { ServiceHttpClient } from '../../integrations/http-client.js';
import type { Dependencies } from '../../plugins/dependencies.js';
import { transaction } from '../identity/store.js';
import { ackComputeStatus, ComputeStatusCache } from './compute-status.js';
import type { AckPoolWorkload } from './ack-pool-coordinator.js';
import { AckNodePoolStore, type AckPoolIdentity } from './ack-pool-store.js';

export class DocumentAckNodePoolStore extends AckNodePoolStore {
  constructor(pool: pg.Pool, identity: AckPoolIdentity, private readonly nodeId: string) {
    super(pool, identity, 'document');
  }

  async counts(client: Pick<pg.PoolClient, 'query'> = this.pool): Promise<{ queued: number; active: number }> {
    const result = await client.query<{ queued: number; active: number }>(`SELECT
      (count(*) FILTER (WHERE NOT started) + (SELECT count(*) FROM public.tasks
        WHERE pending_document_node_id=$1 AND cancel_requested_at IS NULL
          AND state NOT IN ('succeeded', 'failed', 'cancelled', 'cancel_requested')))::int AS queued,
      count(*) FILTER (WHERE started)::int AS active
      FROM processing_node_assignments WHERE node_id=$1 AND NOT settled`, [this.nodeId]);
    return result.rows[0]!;
  }

  // The assignment already exists. Once it has seen a ready pool under the same
  // lock as scale-down, its unfinished receipt will keep that pool alive.
  async admission(): Promise<'ready' | 'starting' | 'contended'> {
    return transaction(this.pool, async client => {
      if (!await this.tryLockTransaction(client)) return 'contended';
      const state = await this.read(client);
      if (!state.readyAt || state.desiredOperation !== null) return 'starting';
      if (state.idleSince) await this.markBusy(client);
      return 'ready';
    });
  }
  async available() { return await this.admission() === 'ready'; }
}

export function documentAckWorkload(pool: pg.Pool, config: AppConfig, ack: DocumentAckConfig,
  dependencies?: { cache?: Dependencies['cache']; documentFetch?: typeof fetch }): AckPoolWorkload {
  const { regionId, clusterId, nodePoolId } = ack;
  const status = new ComputeStatusCache(config.queuePrefix, dependencies?.cache, 'document-parser');
  const target = { kind: 'ack-node-pool', device: 'cpu', regionId, clusterId, nodePoolId } as const;
  const http = new ServiceHttpClient({ fetchImpl: dependencies?.documentFetch, dependency: 'processing_node', operation: 'health' });
  const coordination = { idleMs: ack.idleSeconds * 1000, startupTimeoutMs: ack.startupSeconds * 1000 };
  return {
    name: 'document', store: new DocumentAckNodePoolStore(pool, ack, ack.nodeId),
    startupTimeoutMs: coordination.startupTimeoutMs,
    readCapacity: async signal => {
      try {
        return await http.request(new URL('/ready', ack.baseUrl), { method: 'GET', signal }, { timeoutMs: 3000 },
          async response => response.status === 200 ? ack.concurrency : null);
      } catch { signal?.throwIfAborted(); return null; }
    },
    report: observation => status.publish(ackComputeStatus(target, observation, coordination)),
  };
}
