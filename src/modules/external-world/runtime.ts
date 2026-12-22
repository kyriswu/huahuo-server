import { stat } from 'node:fs/promises';
import { currentApplicationMetrics, observeTaskMetrics } from '../../plugins/metrics.js';
import type pg from 'pg';
import type { AppConfig } from '../../config/config.js';
import { ManticoreWorldStore } from '../../integrations/search-index/world.js';
import type { WorldWake } from './schedule.js';
import { platforms } from '../collection-config/plan.js';
import { discoverWorldPage } from './discovery.js';
import { processWorldItem } from './ingest.js';
import { ensure, maxArticleId, validId } from './material.js';
import { loadWorldProvider, WorldProviderError, type WorldProvider } from './provider.js';
import { createRemoteWorldProvider, type RemoteDependencies } from './remote.js';

// Only the Worker reads the authorized file. Snapshot each job against one immutable provider.
export function worldHandler(pool:pg.Pool,config:AppConfig,deps:RemoteDependencies={}) {
  if (!config.worldEnabled || !config.manticore) return;
  const store = new ManticoreWorldStore(config.manticore);
  const path = config.worldSourceFile;
  const vendor = config.worldRemote ? createRemoteWorldProvider(config,deps) : undefined;
  let cached: {key:string; provider:WorldProvider} | undefined;
  async function source() {
    ensure(path,'WORLD_SOURCE_NOT_CONFIGURED');
    const info = await stat(path,{bigint:true});
    const key = [info.dev,info.ino,info.size,info.mtimeNs,info.ctimeNs].join('/');
    if (cached?.key===key) return cached.provider;
    const provider = await loadWorldProvider(path);
    ensure(provider);
    cached = {key,provider};
    return provider;
  }
  async function discoveryProvider():Promise<WorldProvider> {
    try { return await source(); }
    catch {
      // Claim the page and use the normal PG backoff even if loading the file fails.
      // Never serve previously authorized items from cache after a read failure.
      const unavailable = async ():Promise<never> => { throw new WorldProviderError('WORLD_SOURCE_UNAVAILABLE'); };
      return {platforms,revision:cached?.provider.revision,list:unavailable,detail:unavailable};
    }
  }
  return async (data:WorldWake,allowRemote=true) => {
    const remote = allowRemote ? vendor : undefined;
    let result:'done'|'skipped'|'failed'='failed';
    try {
      if ('sourceKey' in data) {
        if ((remote || path) && typeof data.sourceKey==='string' && data.sourceKey.length<=160) {
          await discoverWorldPage(pool,data.sourceKey,remote ?? await discoveryProvider());
          result='done';
        } else result='skipped';
      } else {
        ensure(typeof data.articleId==='string' && /^[1-9]\d{0,15}$/.test(data.articleId) &&
          validId(Number(data.articleId),maxArticleId));
        // Lazy detail access lets re-indexing, withdrawal and completed writes run without the file.
        const provider = remote ?? (path ? {
          detail:async (input,signal)=>(await source()).detail(input,signal),
        } satisfies Pick<WorldProvider,'detail'> : undefined);
        result=await processWorldItem(pool,store,Number(data.articleId),provider);
      }
    } catch {
      // BullMQ retains error reasons. Only persist a stable code, never source content or file paths.
      throw new Error('WORLD_JOB_FAILED');
    } finally {
      observeTaskMetrics(currentApplicationMetrics(),metrics=>
        metrics.recordWorldJob?.('sourceKey' in data?'discovery':'article',result));
    }
  };
}
