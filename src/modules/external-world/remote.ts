import type { AppConfig } from '../../config/config.js';
import { FunAsrClient, FunAsrError } from '../../integrations/funasr/client.js';
import { digest, seal, unseal } from '../../lib/crypto.js';
import type { Dependencies } from '../../plugins/dependencies.js';
import { createCollectionRegistry, type CollectionRegistry } from '../../integrations/collection/registry.js';
import { platforms } from '../collection-config/plan.js';
import { withWorldAudio } from './audio.js';
import { admitWorldAudio, type WorldAckCapacity } from './capacity.js';
import { mayFetchWorldDetail } from './discovery.js';
import { collectionRoute, searchRevision, type ResolvedWork } from './routing.js';
import { canonicalWorkUrl, WorldProviderError, type WorldItem, type WorldProvider } from './provider.js';

export interface RemoteDependencies {
  registry?: CollectionRegistry;
  cache?: Dependencies['cache'];
  ack?: WorldAckCapacity;
  fetchImpl?: typeof fetch;
  audio?: typeof withWorldAudio;
}

const ttl = 900;
const maxCacheBytes = 256 * 1024;

// A disposable, encrypted transfer from the search worker to the article worker.
// Bind each entry to its provider revision and work. Expired or corrupt entries are misses.
function playbackCache(config:AppConfig, secret:string, cache:Dependencies['cache']) {
  const prefix = config.queuePrefix + ':world:play:';
  const key = (item:WorldItem) => prefix + digest(JSON.stringify([item.platform,item.platformItemId]));
  return {
    async put(item:WorldItem, version:string, work:ResolvedWork) {
      const {candidate} = work;
      if (!cache || !candidate || candidate.material.mediaKind!=='video' || candidate.material.parts.length) return;
      try {
        canonicalWorkUrl(item);
        const id = key(item);
        const value = seal({work,until:Date.now()+ttl*1000},secret+id+version);
        if (value.length<=maxCacheBytes) await cache.set(id,value,'EX',ttl);
      } catch { /* Discovery must also work when only the detail endpoint is available. */ }
    },
    async get(item:WorldItem, version:string) {
      if (!cache) return;
      const id = key(item);
      try {
        const value = await cache.get(id);
        if (!value || value.length>maxCacheBytes) return;
        const entry = unseal<{work:ResolvedWork;until:number}>(value,secret+id+version);
        if (entry.until>Date.now()) return entry.work;
      } catch { /* Signed addresses expire independently of the queue. */ }
    },
  };
}

export function createRemoteWorldProvider(config:AppConfig, deps:RemoteDependencies):WorldProvider {
  const {funAsr} = config;
  const {ack,cache,fetchImpl,audio=withWorldAudio} = deps;
  if (funAsr?.role!=='worker') throw new Error('WORLD_REMOTE_NOT_CONFIGURED');
  const baseUrl = funAsr.compute.provider==='fixed' ? funAsr.compute.baseUrl : ack?.settings.baseUrl;
  if (!baseUrl) throw new Error('WORLD_FUNASR_ENDPOINT');
  const client = new FunAsrClient({apiToken:funAsr.apiToken,requestTimeoutMs:funAsr.taskTimeoutMs,fetchImpl});
  const registry = deps.registry ?? createCollectionRegistry(config,fetchImpl);
  const playback = playbackCache(config,registry.cacheSecret,cache);
  return {
    remote:true, platforms, searchRevision,
    async list(input,signal,providers) {
      const route = collectionRoute(registry,input.platform,providers);
      const page = await route.search(input,{signal});
      return {...page,items:page.items.map(({sourceUrl,platformItemId})=>({sourceUrl,platformItemId})),
        async cacheSelected(ids) {
          const selected = new Set(ids);
          const writes:Promise<void>[] = [];
          for (const item of page.items) {
            if (item.candidate && selected.delete(item.platformItemId)) {
              writes.push(playback.put({...item,platform:input.platform},route.cacheVersion,
                {candidate:item.candidate,from:route.searchVendor}));
            }
          }
          await Promise.all(writes);
        }};
    },
    async detail(item,signal,lease) {
      canonicalWorkUrl(item);
      if (!lease || lease.item.platform!==item.platform || lease.item.platform_item_id!==item.platformItemId) {
        throw new WorldProviderError('WORLD_LEASE_REQUIRED',true);
      }
      const guard = async () => {
        signal.throwIfAborted();
        if (!await mayFetchWorldDetail(lease.pool,lease.id,lease.item.lease_token)) throw new WorldProviderError('WORLD_SOURCE_PAUSED');
        signal.throwIfAborted();
      };
      const beforeRequest = async () => {
        await guard();
        await lease.beginRemoteRound();
      };
      const route = collectionRoute(registry,item.platform,lease.item.providers);
      const ctx = {signal,beforeRequest};
      signal.throwIfAborted();
      const cached = await playback.get(item,route.cacheVersion);
      const reserveAudio = async () => {
        if (ack && funAsr.compute.provider!=='fixed') {
          await guard();
          await admitWorldAudio(lease,ack);
        }
      };
      // Reserve before paying for video details. Mixed feeds may return text.
      const videoOnly = cached || route.videoOnly;
      if (videoOnly) await reserveAudio();
      const work = cached ?? await route.resolve(item,ctx);
      const {candidate} = work;
      if (candidate.material.mediaKind!=='video') {
        await guard();
        return candidate.material;
      }
      if (!cached) await playback.put(item,route.cacheVersion,work);
      if (!videoOnly) await reserveAudio();
      const ids = candidate.media.map(p=>p.id);
      if (!ids.length || ids.length>64 || ids.some(id=>!id) || new Set(ids).size!==ids.length) {
        throw new WorldProviderError('WORLD_MEDIA_INVALID',true);
      }
      // Cached videos bypass detail. Count their first download after admission,
      // even if decoding fails before ASR. Later requests share this lease's debit.
      if (cached) await beforeRequest();
      const parts:string[] = [];
      let length = 0;
      for (const [index,id] of ids.entries()) {
        const idempotencyKey = 'world-'+digest(JSON.stringify([item.platform,item.platformItemId,id==='0'?0:id]));
        const text = await route.transcribePart(item,work,index,!!cached,ctx,
          (urls,budget)=>audio(item.platform,urls,signal,async upload=>{
            await beforeRequest();
            try { return await client.transcribe(baseUrl,{...upload,idempotencyKey},signal); }
            catch (error) {
              if (error instanceof FunAsrError) throw new WorldProviderError('WORLD_ASR_FAILED',!error.retryable,error.retryAfterMs);
              throw error;
            }
          },budget));
        if (text.trim()) {
          length += text.length + (parts.length ? 2 : 0);
          if (length>2_000_000) throw new WorldProviderError('WORLD_TEXT_TOO_LONG',true);
          parts.push(text);
        }
      }
      await guard();
      return {...candidate.material,parts:parts.length ? [{part:'transcript',origin:'asr',text:parts.join('\n\n')}] : []};
    },
  };
}
