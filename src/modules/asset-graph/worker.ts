import { Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import type pg from 'pg';
import type { FastifyBaseLogger } from 'fastify';
import type { AppConfig } from '../../config/config.js';
import { observeTaskMetrics, type TaskMetrics } from '../../plugins/metrics.js';
import { assertQueueControlReady, ensurePeriodicJob, queueControlConnection } from '../tasks/periodic.js';
import { graphGenerator } from './matcher.js';
import { GraphProcessor } from './processor.js';

const RECONCILE_INTERVAL_MS = 10_000;
const RECONCILE_MAX_AGE_MS = 25_000;
const GRAPH_CONCURRENCY = 2;

// Redis delivers bounded wakeups. Committed receipts in PostgreSQL survive lost deliveries.
export function startGraphWorker(pool: pg.Pool, config: AppConfig, logger: FastifyBaseLogger, metrics?: TaskMetrics) {
  if (!config.assetGraphEnabled || !config.assetGraphCompute || !config.workerQueues.includes('generation'))
    return;
  const redis = new Redis(config.redisQueueUrl, { maxRetriesPerRequest: null, connectTimeout: 1500 });
  const control = queueControlConnection(config.redisQueueUrl);
  const processor = new GraphProcessor(pool, config, graphGenerator(config, logger), undefined, logger);
  const stop = new AbortController();
  const queue = new Queue('asset-graph', { connection: control, prefix: config.queuePrefix });
  let draining = false;
  let active = 0;
  const worker = new Worker('asset-graph', async () => {
    for (let n = 0; n < 8 && !draining; n++) {
      const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(95_000)]);
      active++;
      try {
        if (!await processor.run(signal, () => !draining)) break;
      } finally { active--; }
    }
  }, { connection: redis, prefix: config.queuePrefix, concurrency: GRAPH_CONCURRENCY, autorun: false });
  const warn = () => logger.warn({ event: 'asset_graph.deferred' }, 'Asset graph work deferred');
  worker.on('error', warn);
  worker.on('failed', warn);
  redis.on('error', warn);
  queue.on('error', warn);

  let configuring: Promise<void> | undefined;
  let verifiedAt: number | undefined;
  let running: Promise<void> | undefined;
  const configure = async () => {
    // Avoid waiting forever for an initial Redis connection during drain.
    assertQueueControlReady(control);
    if (await queue.getGlobalConcurrency() !== GRAPH_CONCURRENCY) await queue.setGlobalConcurrency(GRAPH_CONCURRENCY);
    for (const lane of ['a', 'b']) {
      if (draining) return;
      await ensurePeriodicJob(queue, lane, 2500, 'consume', { removeOnComplete: true, removeOnFail: 20 });
    }
    if (draining) return;
    verifiedAt = performance.now();
    if (!running) running = worker.run().catch(warn).finally(() => {
      running = undefined;
    });
    if (config.metrics.enabled && metrics?.observeTaskBacklog) {
      try {
        const backlog = await processor.backlog();
        observeTaskMetrics(metrics, m => m.observeTaskBacklog?.('asset-graph', backlog));
      } catch { logger.warn({ event: 'asset_graph.backlog_unavailable' }, 'Asset graph backlog unavailable'); }
    }
  };
  const reconcile = () => {
    if (configuring || draining) return;
    configuring = configure().catch(() => { verifiedAt = undefined; warn(); })
      .finally(() => { configuring = undefined; });
  };
  // Reconcile immediately after the producer connection returns as well as periodically.
  control.on('ready', reconcile);
  reconcile();
  const timer = setInterval(reconcile, RECONCILE_INTERVAL_MS);
  timer.unref();

  let paused: Promise<void> | undefined;
  const drain = () => {
    if (paused) return paused;
    draining = true;
    clearInterval(timer);
    control.off('ready', reconcile);
    paused = worker.pause(true);
    return paused;
  };
  let closing: Promise<void> | undefined;
  return {
    drain,
    healthy: () => !draining && worker.isRunning() && verifiedAt !== undefined &&
      performance.now() - verifiedAt < RECONCILE_MAX_AGE_MS,
    activeJobs: () => active,
    close() {
      closing ??= (async () => {
        const paused = drain();
        // Reconciliation uses its own bounded connection, so closing it cannot
        // interrupt a worker's existing BullMQ lock renewal.
        control.disconnect();
        try {
          await Promise.all([paused, configuring]);
          stop.abort();
          await worker.close();
        } finally {
          await queue.close().finally(() => redis.disconnect());
        }
      })();
      return closing;
    },
  };
}
