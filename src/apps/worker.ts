import type { FastifyBaseLogger } from 'fastify';
import type pg from 'pg';
import type { AppConfig } from '../config/config.js';
import { ackCpuCompute, type AckCpuComputeConfig } from '../integrations/funasr-compute/config.js';
import { createFunAsrCompute, type FunAsrCompute } from '../integrations/funasr-compute/index.js';
import { AliyunAckNodePool, type AckNodePool } from '../integrations/funasr-compute/ack-node-pool.js';
import { readFunAsrCpuCapacity } from '../integrations/funasr-compute/health.js';
import { FunAsrClient } from '../integrations/funasr/client.js';
import { BillingService } from '../modules/billing/service.js';
import { ContentAssetService } from '../modules/content-assets/service.js';
import { gpuReporter } from '../modules/funasr/gpu-status.js';
import { FunAsrJobs } from '../modules/funasr/jobs.js';
import { AckNodePoolCoordinator, type AckPoolWorkload } from '../modules/processing-nodes/ack-pool-coordinator.js';
import { ackComputeStatus, ComputeStatusCache } from '../modules/processing-nodes/compute-status.js';
import { FunAsrNodePoolStore } from '../modules/funasr/node-pool-store.js';
import { documentAckWorkload, DocumentAckNodePoolStore, forecastElasticDocumentNode } from '../modules/processing-nodes/document-ack.js';
import { FunAsrStore } from '../modules/funasr/store.js';
import { RagIngestionJobs } from '../modules/rag/jobs.js';
import { storageFor } from '../modules/storage/port.js';
import { assembleTaskWorkers } from './worker-services.js';
import type { TaskMetrics } from '../plugins/metrics.js';
import type { Dependencies } from '../plugins/dependencies.js';
import { VoiceprintJobs } from '../modules/voiceprint/jobs.js';
import { VoiceprintAssociation } from '../modules/voiceprint/association.js';
import { VoiceprintMatchJobs } from '../modules/voiceprint/match-jobs.js';
import { voiceprintMatchKind } from '../modules/voiceprint/model.js';
import { createVoiceprints } from '../modules/voiceprint/matching.js';

interface WorkerDependencies {
  funAsrCompute?: FunAsrCompute;
  ackNodePool?: AckNodePool;
  documentAckNodePool?: AckNodePool;
  elasticDocumentAckNodePool?: AckNodePool;
  ackNow?: () => number;
  cache?: Dependencies['cache'];
  documentFetch?: typeof fetch;
}

export function createWorkerAckPools(pool: pg.Pool, config: AppConfig, logger?: FastifyBaseLogger,
  dependencies?: WorkerDependencies) {
  const settings = config.funAsr?.role === 'worker' ? config.funAsr : undefined;
  const mode = settings?.compute;
  const document = config.processingNodes.cloudControlEnabled ? config.processingNodes.documentAck : undefined;
  const docWorkload = document && documentAckWorkload(pool, config, document, dependencies);
  const elastic = document?.elastic;
  const now = dependencies?.ackNow ?? Date.now;
  const credentials = config.processingNodes.credentials;
  const elasticStore = elastic && new DocumentAckNodePoolStore(pool, elastic.node, elastic.node.nodeId, false);
  const canStopDocument = elasticStore && (async (client: pg.PoolClient) => !(await elasticStore.read(client)).startedAt);
  const elasticDocument = document && elastic && new AckNodePoolCoordinator(
    dependencies?.elasticDocumentAckNodePool ?? new AliyunAckNodePool({ ...elastic.node, endpointMode: 'vpc', credentials }),
    [documentAckWorkload(pool, config, elastic.node, dependencies, true)],
    {
      idleMs: elastic.node.idleSeconds * 1000, eventPrefix: 'document.elastic.ack', startRetryMs: elastic.startupEstimateMs,
      async shouldStart(client, counts) {
        if (elastic.maxNodes !== 2) return false;
        if (counts.queued > 0) return true;
        const primary = new DocumentAckNodePoolStore(pool, document, document.nodeId);
        const forecast = await forecastElasticDocumentNode(primary, client, document, config.processingNodes.coordination.maxPending, now());
        if (forecast?.scale) logger?.info({ event: 'document.elastic.ack.scale_decision', ...forecast }, 'Document queue can use another CPU node');
        return forecast?.scale ?? false;
      },
    }, logger, now,
  );
  let audio: { store: FunAsrNodePoolStore; coordinator: AckNodePoolCoordinator; settings: AckCpuComputeConfig } | undefined;
  const cpu = ackCpuCompute(mode);
  if (settings && cpu) {
    const requireNano = mode?.provider === 'acs';
    const coldAckFallback = requireNano && !mode.options.cpuImage && settings.maxComputePods !== undefined;
    const store = new FunAsrNodePoolStore(pool, cpu, requireNano, coldAckFallback ? settings.computeWaitMs : undefined);
    const status = new ComputeStatusCache(config.queuePrefix, dependencies?.cache);
    const target = { kind: 'ack-node-pool', device: 'cpu', regionId: cpu.regionId,
      clusterId: cpu.clusterId, nodePoolId: cpu.nodePoolId } as const;
    const coordination = { idleMs: settings.ackFallbackIdleMs ?? settings.idleMs, startupTimeoutMs: cpu.startupTimeoutMs, submissionConcurrency: cpu.submissionConcurrency };
    const asrWorkload: AckPoolWorkload = {
      name: 'funasr', store, startupTimeoutMs: cpu.startupTimeoutMs,
      readCapacity: signal => readFunAsrCpuCapacity(cpu.baseUrl, signal, requireNano),
      report: observation => status.publish(ackComputeStatus(target, observation, coordination)),
    };
    const shared = document && document.regionId === cpu.regionId &&
      document.clusterId === cpu.clusterId && document.nodePoolId === cpu.nodePoolId;
    const ack = dependencies?.ackNodePool ?? new AliyunAckNodePool(
      shared ? { ...cpu, endpointMode: 'vpc', credentials } : { ...cpu, credentials });
    audio = { store, settings: cpu, coordinator: new AckNodePoolCoordinator(ack,
      shared && docWorkload ? [asrWorkload, docWorkload] : [asrWorkload],
      { ...coordination, canStop: shared ? canStopDocument : undefined }, logger, now) };
    // The first ASR delivery and the periodic Worker scan both enter this coordinator.
    if (shared) return { audio, document: audio.coordinator, elasticDocument };
  }
  if (!document || !docWorkload) return { audio, document: undefined, elasticDocument };
  const ack = dependencies?.documentAckNodePool ?? new AliyunAckNodePool({ ...document, endpointMode: 'vpc', credentials });
  return { audio, document: new AckNodePoolCoordinator(ack, [docWorkload],
    { idleMs: document.idleSeconds * 1000, canStop: canStopDocument }, logger, now), elasticDocument };
}

export function createTaskWorkers(pool: pg.Pool, config: AppConfig, metrics?: TaskMetrics, logger?: FastifyBaseLogger,
  dependencies?: WorkerDependencies) {
  const storage = storageFor(config), billing = new BillingService(pool,config);
  const rag = new RagIngestionJobs(pool, config, storage);
  const settings = config.funAsr?.role === 'worker' ? config.funAsr : undefined;
  const mode = settings?.compute;
  const pools = createWorkerAckPools(pool, config, logger, dependencies);
  const compute = mode && (dependencies?.funAsrCompute ?? createFunAsrCompute(mode));
  const gpuCache = mode?.provider === 'acs' && dependencies?.cache
    ? new ComputeStatusCache(config.queuePrefix, dependencies.cache) : undefined;
  const reportGpu = mode?.provider === 'acs' && settings && gpuCache
    ? gpuReporter(pool, mode, settings.idleMs, gpuCache) : undefined;
  const capacity = compute ? { compute, ackFallback: pools.audio, reportGpu, gpuCache } : pools.audio;
  const voice = config.voiceprint && createVoiceprints(config.voiceprint, pool);
  const association = voice && config.voiceprint?.asrEnabled ? new VoiceprintAssociation(voice.matching) : undefined;
  const store = new FunAsrStore(pool, new ContentAssetService(pool, config.appTokenSecret ?? '', config), config.voiceprint?.asrEnabled);
  const storageBucket = config.storageAliyunOss?.bucket ?? config.storageS3?.bucket;
  const asr = settings && capacity ? new FunAsrJobs(pool, settings, capacity,
    new FunAsrClient({ apiToken: settings.apiToken, uploadTimeoutMs: settings.uploadTimeoutMs, strictTaskNotFound: Boolean(pools.audio) }),
    storage, config.storageDriver, storageBucket, store, billing,
    Boolean(association), logger) : undefined;
  const enroll = voice && config.storageAliyunOss &&
    new VoiceprintJobs(pool, storage, config.storageAliyunOss.bucket, voice, config.voiceprint!.consentVersion);
  const match = new VoiceprintMatchJobs(pool, store, storage, config.storageDriver, storageBucket, association);
  const primaryDocument = pools.document === pools.audio?.coordinator ? undefined : pools.document;
  const documentAck = pools.elasticDocument ? {
    async collect(signal?: AbortSignal) {
      const results = await Promise.allSettled([primaryDocument?.collect(signal), pools.elasticDocument!.collect(signal)]);
      for (const result of results) if (result.status === 'rejected') throw result.reason;
    },
  } : primaryDocument;
  const voiceprints = voice && {
    jobs: {
      execute: (attempt: Parameters<VoiceprintJobs['execute']>[0], engine: Parameters<VoiceprintJobs['execute']>[1]) => attempt.task.kind === voiceprintMatchKind
        ? match.execute(attempt, engine)
        : enroll ? enroll.execute(attempt, engine) : engine.fail(attempt, 'VOICEPRINT_SERVICE_UNAVAILABLE', false),
    },
    async cleanup() {
      await voice.roster.revokeDeletedAccounts();
      await voice.roster.cleanup();
    },
    async close() { await Promise.all([association?.close(), voice.store.close()]); },
  };
  return assembleTaskWorkers(pool,config,{rag,storage,billing,asr,documentAck,voiceprints,cache:dependencies?.cache},metrics,logger);
}
