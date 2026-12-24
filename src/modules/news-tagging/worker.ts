import { setTimeout as delay } from 'node:timers/promises';
import type { FastifyBaseLogger } from 'fastify';
import type pg from 'pg';
import type { AppConfig } from '../../config/config.js';
import { ManticoreWorldStore } from '../../integrations/search-index/world.js';
import { createClassifier } from './classifier.js';
import type { ArticleTagger } from './contracts.js';
import { createJevJudge } from './jev.js';
import { processNext, worldReader } from './processor.js';
import { receiveChanges } from './repository.js';
import { JevError, type JevClient } from '../../lib/jev/index.js';

export function startNewsTagging(pool: pg.Pool, config: AppConfig, log: FastifyBaseLogger,
  client?: JevClient, replacement?: ArticleTagger) {
  if (config.role !== 'worker' || !config.worldEnabled || !config.workerQueues.includes('maintenance')) return;
  if (!config.manticore) throw new Error('TAGGING_MANTICORE_REQUIRED');
  const tagger = replacement ?? (client && config.jev &&
    createClassifier('news-v1/' + config.jev.model, {judge:createJevJudge(client)}));
  // Keep the eligibility window, pending work and withdrawals current without a model.
  if (!tagger) log.warn({event:'news_tagging.judge_unavailable',code:'JEV_NOT_CONFIGURED'},
    'News tagging will queue articles until Jev is configured and the worker restarts');
  const read = worldReader(new ManticoreWorldStore(config.manticore));
  const abort = new AbortController();
  const signal = abort.signal;
  let active = 0;
  let failures = 0;
  const run = async () => {
    while (!signal.aborted) {
      let wait = 0;
      try {
        active = 1;
        const changes = await receiveChanges(pool);
        const processed = tagger && !signal.aborted && await processNext(pool,read,tagger,signal);
        if (!processed && !changes) wait = 3000;
        failures = 0;
      } catch (error) {
        if (signal.aborted) return;
        // No article, raw provider response or credentials in diagnostics.
        failures++;
        wait = Math.min(30000, 1000 * 2 ** Math.min(failures,5));
        const code = error instanceof JevError ? error.code :
          error instanceof Error && /^TAGGING_[A-Z_]{1,48}$/.test(error.message) ? error.message : 'TAGGING_FAILED';
        log.warn({event:'news_tagging.iteration_failed',code,failures});
      } finally {
        active = 0;
      }
      if (wait && !signal.aborted) await delay(wait,undefined,{signal}).catch(() => undefined);
    }
  };
  const done = run();
  const drain = () => abort.abort();
  return {activeJobs: () => active, drain, close: async () => { drain(); await done; }};
}
