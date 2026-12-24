import { coolingDown, recordFailure } from './backoff.js';
import type { Lease } from './ledger.js';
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
import { canonicalWorkUrl, WorldProviderError, type WorldItem, type WorldProvider, type WorldMaterial } from './provider.js';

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

interface RemoteProvider extends WorldProvider {
  prepare(item:WorldItem,signal:AbortSignal,lease:Lease):Promise<WorldMaterial|'transcribe'>;
}

export function createRemoteWorldProvider(config:AppConfig, deps:RemoteDependencies):RemoteProvider {
  const {funAsr} = config;
  const {ack,cache,fetchImpl,audio=withWorldAudio} = deps;
  if (funAsr?.role!=='worker') throw new Error('WORLD_REMOTE_NOT_CONFIGURED');
  const baseUrl = funAsr.compute.provider==='fixed' ? funAsr.compute.baseUrl : ack?.settings.baseUrl;
  if (!baseUrl) throw new Error('WORLD_FUNASR_ENDPOINT');
  const client = new FunAsrClient({apiToken:funAsr.apiToken,requestTimeoutMs:funAsr.taskTimeoutMs,fetchImpl});
  const registry = deps.registry ?? createCollectionRegistry(config,fetchImpl);
  const playback = playbackCache(config,registry.cacheSecret,cache);
  async function lookup(item:WorldItem,signal:AbortSignal,lease?:Lease) {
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
    return {guard,beforeRequest,ctx,route,cached,lease};
  }
  return {
    async prepare(item,signal,lease) {
      const {ctx,route,cached,guard}=await lookup(item,signal,lease);
      if (cached || route.videoOnly) return 'transcribe';
      const work=await route.resolve(item,ctx);
      await guard();
      if (work.candidate.material.mediaKind!=='video') return work.candidate.material;
      await playback.put(item,route.cacheVersion,work);
      return 'transcribe';
    },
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
    async detail(item,signal,inputLease) {
      const {guard,beforeRequest,ctx,route,cached,lease}=await lookup(item,signal,inputLease);
      const checkAudio = async () => {
        if (await coolingDown(lease.pool,'asr')) throw new WorldProviderError('WORLD_ASR_WAITING');
      };
      await checkAudio();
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
            // A different replica can be throttled while we download or decode.
            await checkAudio();
            await beforeRequest();
            try { return await client.transcribe(baseUrl,{...upload,idempotencyKey},signal); }
            catch (error) {
              if (error instanceof FunAsrError) {
                // A timed-out synchronous request may still own the CPU slot.
                // Gate other articles too, including jobs queued before the failure.
                const timedOut = error.code==='FUNASR_TIMEOUT' || error.status===408 || error.status===504;
                if (error.status===429 || timedOut || error.code==='FUNASR_TRANSPORT_FAILED') {
                  await recordFailure(lease.pool,'asr',Math.max(30_000,error.retryAfterMs ?? 0));
                }
                const code=error.status===429 ? 'WORLD_ASR_THROTTLED' : timedOut ? 'WORLD_ASR_TIMEOUT' : 'WORLD_ASR_FAILED';
                throw new WorldProviderError(code,!error.retryable,error.retryAfterMs);
              }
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
