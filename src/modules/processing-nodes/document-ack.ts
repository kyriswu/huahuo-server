import type pg from 'pg';
import type { AppConfig } from '../../config/config.js';
import type { DocumentAckConfig, DocumentAckNodeConfig } from '../../config/document-ack.js';
import { ParserExecutionDeferred } from '../../lib/document-parser-machine/index.js';
import { ServiceHttpClient } from '../../integrations/http-client.js';
import type { Dependencies } from '../../plugins/dependencies.js';
import { transaction } from '../identity/store.js';
import { ackComputeStatus, ComputeStatusCache } from './compute-status.js';
import type { AckPoolWorkload } from './ack-pool-coordinator.js';
import { AckNodePoolStore, type AckPoolIdentity } from './ack-pool-store.js';
import { elasticNodeDecision, estimateDocumentSeconds } from './document-node-scaling.js';
import { documentAckNode } from './model.js';

const pendingDocuments = `pending_document_node_id=$1 AND cancel_requested_at IS NULL
  AND state NOT IN ('succeeded', 'failed', 'cancelled', 'cancel_requested')`;

interface WaitingDocument {
  id: string;
  createdAt: Date;
  sizeBytes: number | null;
}

export class DocumentAckNodePoolStore extends AckNodePoolStore {
  constructor(pool: pg.Pool, identity: AckPoolIdentity, private readonly nodeId: string,
    private readonly sharedQueue = true) {
    super(pool, identity, 'document');
  }

  async counts(client: Pick<pg.PoolClient, 'query'> = this.pool): Promise<{ queued: number; active: number }> {
    const result = await client.query<{ queued: number; active: number }>(`SELECT
      (count(*) FILTER (WHERE NOT started) + (SELECT count(*) FROM public.tasks
        WHERE $2 AND ${pendingDocuments}))::int AS queued,
      count(*) FILTER (WHERE started)::int AS active
      FROM processing_node_assignments WHERE node_id=$1 AND NOT settled`, [this.nodeId, this.sharedQueue]);
    return result.rows[0]!;
  }

  async waiting(client: pg.PoolClient, limit: number): Promise<WaitingDocument[]> {
    const { rows } = await client.query<WaitingDocument>(`WITH waiting AS (
      SELECT id, user_id, workspace_id, input_id, kind, created_at FROM public.tasks
      WHERE ${pendingDocuments} ORDER BY created_at, id LIMIT $2
    ), sources AS (
      SELECT w.*, turn.resource_id AS chat_resource,
        CASE WHEN i.body IS JSON OBJECT THEN i.body::json->>'resourceId' END AS file_resource,
        CASE WHEN i.body IS JSON OBJECT THEN i.body::json->>'versionId' END AS rag_version
      FROM waiting w
      LEFT JOIN public.task_inputs i ON i.id=w.input_id AND i.user_id=w.user_id
        AND i.workspace_id IS NOT DISTINCT FROM w.workspace_id
      LEFT JOIN public.chat_turns turn ON w.kind='chat.reply' AND turn.run_id=w.id AND turn.user_id=w.user_id
    )
    SELECT s.id, s.created_at AS "createdAt", coalesce(r.size_bytes, v.source_size)::float8 AS "sizeBytes"
    FROM sources s
    LEFT JOIN public.resources r ON r.user_id=s.user_id AND r.resource_id=coalesce(s.chat_resource,
      CASE WHEN pg_input_is_valid(s.file_resource,'uuid') THEN s.file_resource::uuid END)
    LEFT JOIN public.rag_ingestion_versions v ON s.kind='rag.document-ingest' AND v.user_id=s.user_id
      AND v.workspace_id=s.workspace_id AND v.id=CASE WHEN pg_input_is_valid(s.rag_version,'uuid') THEN s.rag_version::uuid END
    ORDER BY s.created_at, s.id`, [this.nodeId, limit]);
    return rows;
  }

  async reserved(client: pg.PoolClient, limit: number) {
    const { rows } = await client.query<{ createdAt: Date; estimateSeconds: string | null }>(`
      SELECT created_at AS "createdAt", snapshot->>'estimateSeconds' AS "estimateSeconds"
      FROM public.processing_node_assignments WHERE node_id=$1 AND NOT settled
      ORDER BY started DESC, created_at LIMIT $2`, [this.nodeId, limit]);
    return rows;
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

/** Keep unsubmitted work in one queue. The assignment transaction also holds the selected pool's idle lock. */
export async function reserveReadyDocumentNode(pool: pg.Pool, tx: pg.PoolClient, ack: DocumentAckConfig, taskId: string) {
  const elastic = ack.elastic!;
  const primary = new DocumentAckNodePoolStore(pool, ack, ack.nodeId);
  let ready = false;
  let free = 0;
  let selected: { node: ReturnType<typeof documentAckNode>; store: DocumentAckNodePoolStore } | undefined;
  const targets = elastic.maxNodes === 2 ? [ack, elastic.node] : [ack];
  for (const target of targets) {
    const store = target === ack ? primary : new DocumentAckNodePoolStore(pool, target, target.nodeId, false);
    const state = await store.read(tx);
    if (!state.readyAt || state.desiredOperation !== null) continue;
    ready = true;
    if (!await store.tryLockTransaction(tx)) continue;
    const locked = await store.read(tx);
    if (!locked.readyAt || !locked.maxConcurrency || locked.desiredOperation !== null) continue;
    const capacity = Math.min(target.concurrency, locked.maxConcurrency);
    const remaining = capacity - (await store.reserved(tx, capacity)).length;
    if (remaining <= 0) continue;
    free += remaining;
    selected ??= { node: documentAckNode(target), store };
  }
  if (selected) {
    const document = (await primary.waiting(tx, free)).find(entry => entry.id === taskId);
    if (document) {
      await selected.store.markBusy(tx);
      return { node: selected.node, estimateSeconds: estimateDocumentSeconds(document.sizeBytes) };
    }
  }
  throw ready
    ? ParserExecutionDeferred.waitingFor('capacity', documentAckNode(ack).queueSeconds * 1000)
    : ParserExecutionDeferred.waitingFor('startup', ack.startupSeconds * 1000);
}

export async function forecastElasticDocumentNode(primary: DocumentAckNodePoolStore, tx: pg.PoolClient,
  ack: DocumentAckConfig, queueLimit: number, now: number) {
  const elastic = ack.elastic!;
  const state = await primary.read(tx);
  if (!state.startedAt || state.desiredOperation === 0) return;
  const waiting = await primary.waiting(tx, queueLimit);
  if (!waiting.length) return;
  const reservations = await primary.reserved(tx, ack.concurrency);
  const warming = state.readyAt ? 0 : Math.max(5000, elastic.startupEstimateMs - (now - state.startedAt.getTime()));
  const primarySlotsMs = Array.from({ length: ack.concurrency }, (_, index) => {
    const reservation = reservations[index];
    if (!reservation) return warming;
    const durationMs = (Number(reservation.estimateSeconds) || estimateDocumentSeconds()) * 1000;
    return Math.max(warming, 5000, durationMs - (now - reservation.createdAt.getTime()));
  });
  const oldestWaitMs = state.readyAt && reservations.length === ack.concurrency
    ? now - Math.max(state.readyAt.getTime(), waiting[0]!.createdAt.getTime()) : 0;
  return elasticNodeDecision({
    queueMs: waiting.map(item => estimateDocumentSeconds(item.sizeBytes) * 1000),
    primarySlotsMs, concurrency: elastic.node.concurrency,
    startupEstimateMs: elastic.startupEstimateMs, minimumSavingsMs: elastic.minimumSavingsMs, oldestWaitMs,
  });
}

export function documentAckWorkload(pool: pg.Pool, config: AppConfig, ack: DocumentAckNodeConfig,
  dependencies?: { cache?: Dependencies['cache']; documentFetch?: typeof fetch }, elastic = false): AckPoolWorkload {
  const { regionId, clusterId, nodePoolId } = ack;
  const status = new ComputeStatusCache(config.queuePrefix, dependencies?.cache, 'document-parser');
  const target = { kind: 'ack-node-pool', device: 'cpu', regionId, clusterId, nodePoolId } as const;
  const http = new ServiceHttpClient({ fetchImpl: dependencies?.documentFetch, dependency: 'processing_node', operation: 'health' });
  const coordination = { idleMs: ack.idleSeconds * 1000, startupTimeoutMs: ack.startupSeconds * 1000 };
  return {
    name: 'document', store: new DocumentAckNodePoolStore(pool, ack, ack.nodeId, !elastic),
    startupTimeoutMs: coordination.startupTimeoutMs,
    readCapacity: async signal => {
      try {
        return await http.request(new URL('/ready', ack.baseUrl), { method: 'GET', signal }, { timeoutMs: 3000 },
          async response => response.status === 200 ? ack.concurrency : null);
      } catch { signal?.throwIfAborted(); return null; }
    },
    report: elastic ? undefined : observation => status.publish(ackComputeStatus(target, observation, coordination)),
  };
}
