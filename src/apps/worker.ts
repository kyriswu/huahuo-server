import type { FastifyBaseLogger } from 'fastify';
import type pg from 'pg';
import type { AppConfig } from '../config/config.js';
import { createFunAsrCompute } from '../integrations/funasr-compute/index.js';
import { AliyunAckNodePool, type AckNodePool } from '../integrations/funasr-compute/ack-node-pool.js';
import { readFunAsrCpuCapacity } from '../integrations/funasr-compute/health.js';
import { FunAsrClient } from '../integrations/funasr/client.js';
import { BillingService } from '../modules/billing/service.js';
import { ContentAssetService } from '../modules/content-assets/service.js';
import { FunAsrJobs } from '../modules/funasr/jobs.js';
import { FunAsrAckCoordinator } from '../modules/funasr/ack-coordinator.js';
import { FunAsrNodePoolStore } from '../modules/funasr/node-pool-store.js';
import { FunAsrStore } from '../modules/funasr/store.js';
import { RagIngestionJobs } from '../modules/rag/jobs.js';
import { storageFor } from '../modules/storage/port.js';
import { TaskWorkers } from '../modules/tasks/queue.js';
import type { TaskMetrics } from '../plugins/metrics.js';

export function createTaskWorkers(pool: pg.Pool, config: AppConfig, metrics?: TaskMetrics, logger?: FastifyBaseLogger,
  dependencies?: { ackNodePool?: AckNodePool }) {
  const storage = storageFor(config);
  const rag = new RagIngestionJobs(pool, config, storage);
  const settings = config.funAsr?.role === 'worker' ? config.funAsr : undefined;
  const mode = settings?.compute;
  let capacity: ConstructorParameters<typeof FunAsrJobs>[2] | undefined;
  if (mode?.provider === 'ack-cpu') {
    const store = new FunAsrNodePoolStore(pool, mode);
    const ack = dependencies?.ackNodePool ?? new AliyunAckNodePool({ ...mode, credentials: config.processingNodes.credentials });
    const coordinator = new FunAsrAckCoordinator(store, ack, signal => readFunAsrCpuCapacity(mode.baseUrl, signal),
      { idleMs: settings!.idleMs, startupTimeoutMs: mode.startupTimeoutMs }, logger);
    capacity = { coordinator, store };
  } else if (mode) {
    const compute = createFunAsrCompute(mode);
    if (compute) capacity = { compute };
  }
  const asr = settings && capacity ? new FunAsrJobs(pool, settings, capacity,
    new FunAsrClient({ apiToken: settings.apiToken, uploadTimeoutMs: settings.uploadTimeoutMs, strictTaskNotFound: mode?.provider === 'ack-cpu' }),
    storage, config.storageDriver, config.storageAliyunOss?.bucket ?? config.storageS3?.bucket,
    new FunAsrStore(pool, new ContentAssetService(pool, config.appTokenSecret ?? '', config)), new BillingService(pool, config)) : undefined;
  return new TaskWorkers(pool, config, rag, metrics, logger, asr);
}
