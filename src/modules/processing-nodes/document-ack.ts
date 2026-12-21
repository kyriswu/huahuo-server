import type pg from 'pg';
import type { AppConfig } from '../../config/config.js';
import type { DocumentAckConfig, DocumentAckEndpoint } from '../../config/document-ack.js';
import type { Dependencies } from '../../plugins/dependencies.js';
import { ParserExecutionDeferred } from '../../lib/document-parser-machine/index.js';
import { decodeDocumentReference } from '../ingestion/document-reference.js';
import { readJsonResponse, ServiceHttpClient } from '../../integrations/http-client.js';
import { ackComputeStatus, ComputeStatusCache } from './compute-status.js';
import type { AckPoolWorkload } from './ack-pool-coordinator.js';
import { AckNodePoolStore, type AckNodePoolState } from './ack-pool-store.js';
import { documentTimeFactor, elasticNodeDecision, estimateDocumentSeconds } from './document-node-scaling.js';
import { documentAckNode } from './model.js';
import type { AckNodePoolSize } from '../../integrations/funasr-compute/ack-node-pool.js';

const pendingDocuments = `pending_document_node_id=$1 AND cancel_requested_at IS NULL
  AND state NOT IN ('succeeded', 'failed', 'cancelled', 'cancel_requested')`;

interface WaitingDocument {
  id: string;
  createdAt: Date;
  sizeBytes: number | null;
  reference: string | null;
}

function estimate(document: WaitingDocument) {
  let pages: number | undefined;
  try { pages = decodeDocumentReference(document.reference)?.pageCount; }
  catch { /* A damaged receipt is handled by its owner, never block the rest of the queue. */ }
  return estimateDocumentSeconds(document.sizeBytes, pages);
}

export class DocumentAckNodePoolStore extends AckNodePoolStore {
  readonly timeFactors = new Map<string, number>();

  constructor(pool: pg.Pool, readonly config: DocumentAckConfig) { super(pool, config); }

  async counts(client: Pick<pg.PoolClient, 'query'> = this.pool): Promise<{ queued: number; active: number }> {
    const { rows } = await client.query<{ queued: number; active: number }>(`SELECT
      (count(*) FILTER (WHERE NOT started) + (SELECT count(*) FROM public.tasks WHERE ${pendingDocuments}))::int AS queued,
      count(*) FILTER (WHERE started)::int AS active
      FROM public.processing_node_assignments WHERE node_id=ANY($2::uuid[]) AND NOT settled`,
    [this.config.queueId, this.config.endpoints.map(endpoint => endpoint.nodeId)]);
    return rows[0]!;
  }

  async waiting(client: pg.PoolClient, limit: number): Promise<WaitingDocument[]> {
    const { rows } = await client.query<WaitingDocument>(`WITH waiting AS (
      SELECT id, user_id, workspace_id, input_id, kind, created_at, external_reference FROM public.tasks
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
    SELECT s.id, s.external_reference AS reference, s.created_at AS "createdAt", coalesce(r.size_bytes, v.source_size)::float8 AS "sizeBytes"
    FROM sources s
    LEFT JOIN public.resources r ON r.user_id=s.user_id AND r.resource_id=coalesce(s.chat_resource,
      CASE WHEN pg_input_is_valid(s.file_resource,'uuid') THEN s.file_resource::uuid END)
    LEFT JOIN public.rag_ingestion_versions v ON s.kind='rag.document-ingest' AND v.user_id=s.user_id
      AND v.workspace_id=s.workspace_id AND v.id=CASE WHEN pg_input_is_valid(s.rag_version,'uuid') THEN s.rag_version::uuid END
    ORDER BY s.created_at, s.id`, [this.config.queueId, limit]);
    return rows;
  }

  async reserved(client: pg.PoolClient, nodeId: string, excludeRequestId?: string) {
    const { rows } = await client.query<{ createdAt: Date; estimateSeconds: string | null }>(`SELECT
      created_at AS "createdAt", snapshot->>'estimateSeconds' AS "estimateSeconds"
      FROM public.processing_node_assignments WHERE node_id=$1 AND NOT settled AND request_id IS DISTINCT FROM $3
      ORDER BY started DESC, created_at LIMIT $2`, [nodeId, this.config.concurrency, excludeRequestId ?? null]);
    return rows;
  }

  readyEndpoints(state: AckNodePoolState, now = Date.now()) {
    const readiness = state.documentReadiness;
    if (!readiness || state.desiredOperation === 0 || now - readiness.observedAt.getTime() > 30_000) return [];
    return this.config.endpoints.filter(endpoint => readiness.endpointIds.includes(endpoint.nodeId));
  }
}

export async function reserveReadyDocumentNode(store: DocumentAckNodePoolStore, tx: pg.PoolClient, taskId: string) {
  const ack = store.config;
  const shortWait = ParserExecutionDeferred.waitingFor('capacity', documentAckNode(ack).queueSeconds * 1000);
  if (!await store.tryLockTransaction(tx)) throw shortWait;
  const endpoints = store.readyEndpoints(await store.read(tx));
  if (!endpoints.length) throw ParserExecutionDeferred.waitingFor('startup', ack.startupSeconds * 1000);

  let free = 0;
  let selected: DocumentAckEndpoint | undefined;
  for (const endpoint of endpoints) {
    const remaining = ack.concurrency - (await store.reserved(tx, endpoint.nodeId)).length;
    if (remaining <= 0) continue;
    free += remaining;
    selected ??= endpoint;
  }
  if (selected) {
    const document = (await store.waiting(tx, free)).find(entry => entry.id === taskId);
    if (document) {
      await store.markBusy(tx);
      return { node: documentAckNode(ack, selected), estimateSeconds: estimate(document) };
    }
  }
  throw shortWait;
}

export async function forecastElasticDocumentNode(store: DocumentAckNodePoolStore, tx: pg.PoolClient,
  state: AckNodePoolState, queueLimit: number, now: number, desiredNodes: AckNodePoolSize) {
  const startedAt = state.startedAt;
  if (!startedAt || desiredNodes === 0) return false;
  const { startupEstimateMs, concurrency, minimumSavingsMs } = store.config;
  const waiting = await store.waiting(tx, queueLimit);
  if (!waiting.length) return false;
  const endpoints = store.readyEndpoints(state, now).slice(0, desiredNodes);
  const reservations = await Promise.all(endpoints.map(endpoint => store.reserved(tx, endpoint.nodeId)));
  const factors = endpoints.map(endpoint => store.timeFactors.get(endpoint.nodeId) ?? 1);
  const currentSlotsMs = reservations.flatMap((active, node) => Array.from({ length: concurrency }, (_, index) => {
    const reservation = active[index];
    if (!reservation) return 0;
    const durationMs = (Number(reservation.estimateSeconds) || estimateDocumentSeconds()) * 1000 * factors[node]!;
    return Math.max(5000, durationMs - (now - reservation.createdAt.getTime()));
  }));
  // Requested nodes that are still starting contribute their estimated future slots.
  for (let node = endpoints.length; node < desiredNodes; node++) {
    const warming = node === 0 ? Math.max(5000, startupEstimateMs - (now - startedAt.getTime())) : startupEstimateMs;
    currentSlotsMs.push(...Array<number>(concurrency).fill(warming));
  }
  const full = endpoints.length === desiredNodes && reservations.every(active => active.length >= concurrency);
  const oldestWaitMs = full && state.readyAt
    ? now - Math.max(state.readyAt.getTime(), waiting[0]!.createdAt.getTime()) : 0;
  return elasticNodeDecision({ queueMs: waiting.map(item => estimate(item) * 1000),
    timeFactors: factors.flatMap(factor => Array<number>(concurrency).fill(factor)),
    currentSlotsMs, concurrency, startupEstimateMs, minimumSavingsMs, oldestWaitMs }).scale;
}

export function documentAckWorkload(pool: pg.Pool, config: AppConfig, ack: DocumentAckConfig,
  dependencies?: { cache?: Dependencies['cache']; documentFetch?: typeof fetch }): AckPoolWorkload {
  const { regionId, clusterId, nodePoolId } = ack;
  const store = new DocumentAckNodePoolStore(pool, ack);
  const status = new ComputeStatusCache(config.queuePrefix, dependencies?.cache, 'document-parser');
  const target = { kind: 'ack-node-pool', device: 'cpu', regionId, clusterId, nodePoolId } as const;
  const http = new ServiceHttpClient({ fetchImpl: dependencies?.documentFetch, dependency: 'processing_node', operation: 'health' });
  const coordination = { idleMs: ack.idleSeconds * 1000, startupTimeoutMs: ack.startupSeconds * 1000 };
  return {
    name: 'document', store, startupTimeoutMs: coordination.startupTimeoutMs,
    expansion: {
      maxNodes: ack.maxNodes,
      retryMs: ack.startupEstimateMs,
      needed: (client, state, now, desiredNodes) => forecastElasticDocumentNode(store, client, state, config.processingNodes.coordination.maxPending, now, desiredNodes),
    },
    readCapacity: async signal => {
      const checks = await Promise.all(ack.endpoints.map(async endpoint => {
        try {
          return await http.request(new URL('/ready', endpoint.baseUrl), { method: 'GET', signal }, { timeoutMs: 3000 },
            async response => {
              if (response.status !== 200) return null;
              // Capacity still depends on HTTP readiness. Metadata is only a scheduling hint.
              const info = await readJsonResponse(response, 64 * 1024).catch(() => null);
              const workers: unknown = info && typeof info === 'object' && 'workers' in info ? info.workers : undefined;
              store.timeFactors.set(endpoint.nodeId, documentTimeFactor(Array.isArray(workers) ? workers.length : undefined));
              return endpoint.nodeId;
            });
        } catch { signal?.throwIfAborted(); return null; }
      }));
      return { slotsPerEndpoint: ack.concurrency, endpointIds: checks.filter(id => id !== null) };
    },
    report: observation => status.publish(ackComputeStatus(target, observation, coordination)),
  };
}
