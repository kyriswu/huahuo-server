import type { ProviderClients } from '../../integrations/data-providers/request.js';
import { endpointId, operations, dataXPaths, justOnePaths, tikHubCollection, type RecordCall } from '../../integrations/data-providers/catalog.js';
import { ProviderHealth, type HealthReader } from '../../integrations/data-providers/health.js';
import { EndpointCircuit } from './endpoint-circuit.js';
import type { CollectionContext, StartCall } from '../../integrations/collection/types.js';
import { stageNote } from '../external-links/collected.js';
import type { Lease } from './ledger.js';
import type { AppConfig } from '../../config/config.js';
import { digest, seal, unseal } from '../../lib/crypto.js';
import type { Dependencies } from '../../plugins/dependencies.js';
import { createCollectionRegistry, type CollectionRegistry } from '../../integrations/collection/registry.js';
import { platforms } from '../collection-config/plan.js';
import { extractWorldAudio } from './audio.js';
import { preparePart, registerWorldAsr, reserveParts, resumePreparation, type WorldStorage } from './asr.js';
import { mayFetchWorldDetail } from './discovery.js';
import { collectionRoute, prioritize, searchRevision, type ResolvedWork } from './routing.js';
import { canonicalWorkUrl, WorldProviderError, type WorldItem, type WorldProvider, type WorldMaterial } from './provider.js';

export interface RemoteDependencies {
  health?:HealthReader;
  startCall?:StartCall;
  registry?: CollectionRegistry;
  record?: RecordCall;
  clients?: ProviderClients;
  cache?: Dependencies['cache'];
  target?: WorldStorage;
  fetchImpl?: typeof fetch;
  audio?: typeof extractWorldAudio;
}

const ttl = 900;
const maxCacheBytes = 256 * 1024;
const videoOnlyDetails=new Set([dataXPaths.noteVideo,'/api/'+justOnePaths.noteVideo,tikHubCollection.noteVideoDetail]);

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

interface RemoteProvider extends Omit<WorldProvider,'detail'> {
  detail(item:WorldItem,signal:AbortSignal,lease?:Lease):Promise<WorldMaterial|'waiting_asr'>;
  prepare(item:WorldItem,signal:AbortSignal,lease:Lease):Promise<WorldMaterial|'transcribe'>;
}

export function createRemoteWorldProvider(config:AppConfig, deps:RemoteDependencies):RemoteProvider {
  const {target,cache,fetchImpl,audio=extractWorldAudio} = deps;
  const health=deps.health??new ProviderHealth(config.queuePrefix,cache);
  const circuit=new EndpointCircuit(config.queuePrefix,cache,health);
  const acquireEndpoint=(id:string)=>circuit.acquire(id);
  // A recent but expired outage is a tie breaker only. It cannot veto a real
  // call, take precedence over a successful sample, or suppress a recovery probe.
  async function staleFailures(platform:string,capability:'search'|'detail') {
    const last=new Set<string>();
    if (!health.snapshots) return last;
    const ops=operations.filter(op=>op.module==='collection' && op.source===platform &&
      op.capability===capability && !videoOnlyDetails.has(op.path));
    const readings=await health.snapshots(ops.map(endpointId)).catch(()=>undefined);
    for (const op of ops) {
      const entry=readings?.get(endpointId(op));
      if (entry?.health==='UNKNOWN' && !entry.abnormalAt && entry.level==='STALE' &&
          entry.officialLevel==='UNHEALTHY_ZERO' && entry.checked && entry.checked>Date.now()-3600_000 &&
          entry.checked<=Date.now() && (entry.successAt??0)<entry.checked) last.add(op.provider);
    }
    return last;
  }
  const registry = deps.registry ?? createCollectionRegistry(config,fetchImpl,deps.record,deps.clients);
  const playback = playbackCache(config,registry.cacheSecret,cache);
  const stage = (id:string,token:string) => stageNote(cache,config.queuePrefix,registry.cacheSecret,id,token);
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
    const ctx = {signal,beforeRequest,noteTokens:new Map<string,string>(),startCall:deps.startCall,
      verifiedNote:route.autoSwitch && item.platform==='xiaohongshu'?{}:undefined,
      acquireEndpoint:route.autoSwitch?acquireEndpoint:undefined,idempotencyScope:lease.item.lease_token,origin:{
      topicId:lease.item.source_key?.split(':topic:')[1],articleId:lease.item.article_id,
      reason:lease.item.attempts>0?'retry':'regular',
    }} satisfies CollectionContext;
    signal.throwIfAborted();
    const cached = await playback.get(item,route.cacheVersion);
    const acceptDetail = async () => {
      await guard();
      const token=ctx.noteTokens.get(item.platformItemId);
      if (item.platform==='xiaohongshu' && token) {
        await stage(item.platformItemId,token);
        ctx.noteTokens.delete(item.platformItemId);
      }
    };
    const resolve=async()=>route.resolve(item,ctx,route.autoSwitch?await staleFailures(item.platform,'detail'):undefined);
    return {acceptDetail,beforeRequest,ctx,route,cached,lease,resolve};
  }
  return {
    async prepare(item,signal,lease) {
      const {route,cached,acceptDetail,resolve}=await lookup(item,signal,lease);
      if (cached || route.videoOnly) return 'transcribe';
      const work=await resolve();
      await acceptDetail();
      if (work.candidate.material.mediaKind!=='video') return work.candidate.material;
      await playback.put(item,route.cacheVersion,work);
      return 'transcribe';
    },
    remote:true, platforms, searchRevision,
    prepareSearch:key=>staleFailures(key.split(':')[0]!,'search'),
    searchVendors(platform,providers,last) {
      const ids=collectionRoute(registry,platform,providers).searchVendors;
      return ids && prioritize(ids,last);
    },
    async list(input,signal,providers,vendor) {
      const route = collectionRoute(registry,input.platform,providers);
      const noteTokens=new Map<string,string>();
      const page = await route.search(input,{signal,noteTokens,startCall:deps.startCall,
        acquireEndpoint:route.autoSwitch?acquireEndpoint:undefined,idempotencyScope:input.scanId,origin:{
        topicId:input.tagId,page:input.page,reason:input.retry?'retry':'regular',
      }},vendor);
      return {...page,items:page.items.map(({sourceUrl,platformItemId})=>({sourceUrl,platformItemId})),
        async cacheSelected(ids,accepted=ids) {
          const selected = new Set(ids);
          const writes:Promise<void>[] = [];
          if (input.platform==='xiaohongshu') {
            for (const id of accepted) {
              const token=noteTokens.get(id);
              if (token) writes.push(stage(id,token));
            }
          }
          for (const item of page.items) {
            if (item.candidate && selected.delete(item.platformItemId)) {
              writes.push(playback.put({...item,platform:input.platform},route.cacheVersion,
                {candidate:item.candidate,from:page.from}));
            }
          }
          await Promise.all(writes);
        }};
    },
    async detail(item,signal,inputLease) {
      const {acceptDetail,beforeRequest,ctx,route,cached,lease,resolve}=await lookup(item,signal,inputLease);
      if (target && await resumePreparation(lease,target)) return 'waiting_asr';
      const work = cached ?? await resolve();
      const {candidate} = work;
      if (ctx.noteTokens.size || candidate.material.mediaKind!=='video') await acceptDetail();
      if (candidate.material.mediaKind!=='video') {
        if (lease.item.asr_material) throw new WorldProviderError('WORLD_MEDIA_CHANGED',true);
        return candidate.material;
      }
      if (!target) throw new WorldProviderError('WORLD_AUDIO_STORAGE_UNAVAILABLE');
      if (!cached) await playback.put(item,route.cacheVersion,work);
      const parts = await reserveParts(lease,target.bucket,candidate);
      for (const part of parts) {
        if (part.ready_at) continue;
        await route.preparePart(item,work,part.ordinal,!!cached,ctx,
          (urls,budget)=>preparePart(lease,target,part,async (wav,directory)=>{
            // A stale playback URL may have caused another detail request.
            if (cached) await beforeRequest();
            if (!cached || ctx.noteTokens.size) await acceptDetail();
            await audio(item.platform,urls,wav,directory,signal,budget);
          }));
      }
      await registerWorldAsr(lease);
      return 'waiting_asr';
    },
  };
}
