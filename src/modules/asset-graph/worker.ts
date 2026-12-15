import { Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import type pg from 'pg';
import type { FastifyBaseLogger } from 'fastify';
import type { AppConfig } from '../../config/config.js';
import { graphSearch } from './matcher.js';
import { GraphProcessor } from './processor.js';
import { budgetedGenerator } from './budget.js';
// Redis delivers bounded wakeups. Committed receipts in PostgreSQL survive lost deliveries.
export function startGraphWorker(pool: pg.Pool, config: AppConfig, logger: FastifyBaseLogger) {
  if (!config.assetGraphAccounts?.length || !config.assetGraphCompute || !config.workerQueues.includes('generation'))
    return;
  const redis = new Redis(config.redisQueueUrl, { maxRetriesPerRequest: null });
  const options = { connection: redis, prefix: config.queuePrefix };
  const index = graphSearch(config, pool), processor = new GraphProcessor(pool, config, index, budgetedGenerator(redis, config, logger));
  const stop = new AbortController();
  const queue = new Queue('asset-graph', options);
  const worker = new Worker('asset-graph', async () => {
    for (let n = 0; n < 8 && !stop.signal.aborted; n++) {
      const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(95000)]);
      if (!await processor.run(signal))
        break;
    }
  }, { ...options, concurrency: 2, autorun: false });
  const warn = () => logger.warn({ event: 'asset_graph.deferred' }, 'Asset graph work deferred');
  worker.on('error', warn);
  worker.on('failed', warn);
  redis.on('error', warn);
  queue.on('error', warn);
  let started = false;
  const configure = async () => {
    await queue.setGlobalConcurrency(2);
    for (const lane of ['a', 'b'])
      await queue.upsertJobScheduler(lane, { every: 2500 }, { name: 'consume', opts: { removeOnComplete: true, removeOnFail: 20 } });
    if (!started && !stop.signal.aborted) {
      started = true;
      void worker.run().catch(warn).finally(() => { started = false; });
    }
  };
  let configuring = false;
  const retry = () => {
    if (started || configuring || stop.signal.aborted) return;
    configuring = true;
    void configure().catch(warn).finally(() => { configuring = false; });
  };
  retry();
  const timer = setInterval(retry, 15000);
  timer.unref();
  return async () => {
    clearInterval(timer);
    stop.abort();
    try {
      await worker.close();
    } finally {
      await Promise.allSettled([queue.close(), index.close()]);
      redis.disconnect();
    }
  };
}
