import { Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import type pg from 'pg';
import type { FastifyBaseLogger } from 'fastify';
import type { AppConfig } from '../../config/config.js';
import type { JevClient } from '../../lib/jev/index.js';
import { observeTaskMetrics, withApplicationMetrics, type TaskMetrics } from '../../plugins/metrics.js';
import { createConfiguredJevClient } from '../jev/service.js';
import { assertQueueControlReady, ensurePeriodicJob, queueControlConnection } from '../tasks/periodic.js';
import { RuntimeSettings, currentRuntimeConfig } from '../runtime-settings/service.js';
import { createGraphReviewer } from './jev-selector.js';
import { graphGenerator } from './matcher.js';
import type { GraphVectorIndex } from './vector-index.js';
import { GraphProcessor } from './processor.js';

const RECONCILE_INTERVAL_MS = 10_000;
const RECONCILE_MAX_AGE_MS = 25_000;
const queueName = 'asset-graph';

// Redis delivers bounded wakeups. Committed receipts in PostgreSQL survive lost deliveries.
export function startGraphWorker(pool: pg.Pool, config: AppConfig, logger: FastifyBaseLogger, metrics?: TaskMetrics, jev?: JevClient, index?: GraphVectorIndex) {
  if (!config.assetGraphEnabled || !config.assetGraphCompute || !config.workerQueues.includes('generation'))
    return;
  const client = config.assetGraphReviewProvider === 'jev' ? jev ?? createConfiguredJevClient(config, logger) : undefined;
  if (config.assetGraphReviewProvider === 'jev' && !client) {
    logger.warn({event: 'asset_graph.jev_not_configured', reason: 'JEV_NOT_CONFIGURED'}, 'Graph receipts remain pending until Jev is configured');
    return;
  }
  let concurrency = config.assetGraphConcurrency;
  const settings = new RuntimeSettings(pool, config);
  const redis = new Redis(config.redisQueueUrl, { maxRetriesPerRequest: null, connectTimeout: 1500 });
  const control = queueControlConnection(config.redisQueueUrl);
  const generate = graphGenerator(config, logger);
  const processor = new GraphProcessor(pool, config, generate, createGraphReviewer(config.assetGraphReviewProvider, generate, client), logger, metrics, index);
  const queue = new Queue(queueName, { connection: control, prefix: config.queuePrefix });
  let draining = false;
  let active = 0;
  observeTaskMetrics(metrics, m => m.setTaskWorkerCapacity?.(queueName, concurrency));

  // A single periodic dispatcher fills actual free slots, even when the configured
  // ceiling is hundreds. Fixed wakeup IDs bound duplicate dispatch across replicas.
  const refill = async () => {
    if (draining) return;
    assertQueueControlReady(control);
    const counts = await queue.getJobCounts('active', 'waiting');
    // The dispatcher itself will release its BullMQ slot when it returns.
    const outstanding = Math.max(0, (counts.active ?? 0) + (counts.waiting ?? 0) - 1);
    const needed = await processor.availableAccounts(concurrency - outstanding);
    if (!needed || draining) return;
    const jobs = await queue.getJobs(['active', 'waiting'], 0, concurrency + 1);
    const occupied = new Set(jobs.map(job => job.id));
    const additions = [];
    for (let i = 1; i <= concurrency && additions.length < needed; i++) {
      const jobId = 'graph-slot-' + i;
      if (!occupied.has(jobId))
        additions.push({name: 'consume', data: {}, opts: {jobId, removeOnComplete: true, removeOnFail: true}});
    }
    if (additions.length && !draining) await queue.addBulk(additions);
  };
  const worker = new Worker(queueName, async job => {
    if (job.name === 'dispatch') {
      await refill();
      return;
    }
    for (let n = 0; n < 8 && !draining; n++) {
      const signal = AbortSignal.timeout(95_000);
      active++;
      observeTaskMetrics(metrics, m => m.changeTaskWorkerActive?.(queueName, 1));
      try {
        if (!await withApplicationMetrics(metrics, () => processor.run(signal, () => !draining))) break;
      } finally {
        active--;
        observeTaskMetrics(metrics, m => m.changeTaskWorkerActive?.(queueName, -1));
      }
    }
  }, { connection: redis, prefix: config.queuePrefix, concurrency, autorun: false });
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
    const nextConcurrency = await settings.run(async () => currentRuntimeConfig()?.assetGraphConcurrency ?? config.assetGraphConcurrency);
    if (draining) return;
    if (await queue.getGlobalConcurrency() !== nextConcurrency) await queue.setGlobalConcurrency(nextConcurrency);
    if (draining) return;
    concurrency = nextConcurrency;
    worker.concurrency = concurrency;
    observeTaskMetrics(metrics, m => m.setTaskWorkerCapacity?.(queueName, concurrency));
    // Retire the second fixed wakeup from the previous implementation.
    if (await queue.getJobScheduler('b')) await queue.removeJobScheduler('b');
    if (draining) return;
    await processor.cleanup(AbortSignal.timeout(12_000)).catch(() =>
      logger.warn({event:'asset_graph.index_cleanup_deferred'}, 'Graph index cleanup deferred'));
    await ensurePeriodicJob(queue, 'a', 2500, 'dispatch', { removeOnComplete: true, removeOnFail: 20 });
    if (draining) return;
    verifiedAt = performance.now();
    if (!running) running = worker.run().catch(warn).finally(() => {
      running = undefined;
    });
    if (config.metrics.enabled && metrics?.observeTaskBacklog) {
      try {
        const backlog = await processor.backlog();
        observeTaskMetrics(metrics, m => m.observeTaskBacklog?.(queueName, backlog));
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
          // Active jobs have their own request deadlines. Let them settle on
          // graceful shutdown instead of cancelling an already sent Jev call.
          await worker.close();
        } finally {
          await queue.close().finally(() => redis.disconnect());
        }
      })();
      return closing;
    },
  };
}
