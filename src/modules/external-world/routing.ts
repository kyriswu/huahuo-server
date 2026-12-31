import type { CollectionRegistry } from '../../integrations/collection/registry.js';
import { WorldProviderError, type CollectionContext, type SearchInput, type WorldCandidate, type WorldItem } from '../../integrations/collection/types.js';
import type { Platform } from '../collection-config/plan.js';
import { collectionCandidates, defaultProviders, providerOptions, validProviders, type CollectionVendor } from '../data-providers/collection.js';
import { videoDownloadByteLimit, type DownloadBudget } from '../tasks/video-download.js';

export interface ResolvedWork {
  candidate:WorldCandidate;
  from:CollectionVendor;
}

function policy(platform:Platform, raw:unknown) {
  const selected = raw ?? defaultProviders(platform);
  if (!validProviders(platform,selected)) throw new WorldProviderError('WORLD_ROUTE_INVALID',true);
  return {...selected};
}

export function searchRevision(platform:Platform, raw:unknown) {
  const selected=policy(platform,raw);
  return [selected.autoSwitch?'world-auto-v1':'world-v2',platform,selected.search].join(':');
}

function missing():never {
  throw new WorldProviderError('WORLD_PROVIDER_NOT_CONFIGURED',false,60_000);
}

function mediaFailure(error:unknown) {
  return error instanceof WorldProviderError && !error.blocked &&
    ['WORLD_MEDIA_UNAVAILABLE','WORLD_PLAYBACK_UNAVAILABLE'].includes(error.code);
}

function temporaryDetailFailure(error:unknown) {
  return error instanceof WorldProviderError && !error.blocked &&
    ['WORLD_PROVIDER_UNAVAILABLE','WORLD_PROVIDER_HTTP_FAILED','WORLD_PROVIDER_THROTTLED',
      'WORLD_PLAYBACK_UNAVAILABLE','WORLD_MEDIA_UNAVAILABLE'].includes(error.code);
}

// This is a decision about the current task. It never changes shared technical health.
export function canSwitchEndpoint(error:unknown):error is WorldProviderError {
  return error instanceof WorldProviderError && !error.blocked && (temporaryDetailFailure(error) ||
    ['WORLD_ENDPOINT_DEFERRED','WORLD_PROVIDER_ENDPOINT_UNAVAILABLE','WORLD_PROVIDER_ACCOUNT','WORLD_PROVIDER_RESPONSE_INVALID','WORLD_PAGE_INVALID',
      'WORLD_PROVIDER_REJECTED_301','WORLD_PROVIDER_REJECTED_500','WORLD_PROVIDER_REJECTED_502',
      'WORLD_PROVIDER_REJECTED_503','WORLD_PROVIDER_REJECTED_504'].includes(error.code));
}

function sameParts(expected:WorldCandidate, next:WorldCandidate) {
  if (expected.material.mediaKind!==next.material.mediaKind || expected.mediaKey!==next.mediaKey ||
      expected.media.length!==next.media.length || expected.media.some((part,i)=>part.id!==next.media[i]?.id)) {
    throw new WorldProviderError('WORLD_MEDIA_CHANGED',true);
  }
}

export function prioritize<T extends string>(vendors:T[],last?:ReadonlySet<string>) {
  return last?.size ? [...vendors].sort((a,b)=>Number(last.has(a))-Number(last.has(b))) : vendors;
}

function retryReason(previous:WorldProviderError | undefined,error:WorldProviderError) {
  if (previous?.code!=='WORLD_ENDPOINT_DEFERRED') return error;
  return error.code==='WORLD_ENDPOINT_DEFERRED' && (error.retryAfterMs??0)<(previous.retryAfterMs??0) ? error : previous;
}

// A route belongs to one leased work or page. Never mutate a global provider selection.
export function collectionRoute({adapters}:CollectionRegistry, platform:Platform, raw:unknown) {
  const selected=policy(platform,raw);
  const {search,detail,fallback,media,autoSwitch}=selected;
  const candidates=collectionCandidates(platform,selected,Object.keys(adapters));
  const primary=adapters[detail];
  const cacheVersion=JSON.stringify([platform==='bilibili'?'bilibili-v2':platform,search,detail,fallback,media,
    ...(autoSwitch?['auto-v1']:[])]);
  const used=new Set<CollectionVendor>();
  const retryable=autoSwitch?canSwitchEndpoint:temporaryDetailFailure;
  const details=candidates.detail.filter(id=>adapters[id]?.detail);
  const searches=candidates.search.filter(id=>adapters[id]?.search);
  const fallbackContext=(ctx:CollectionContext):CollectionContext=>({...ctx,origin:{...ctx.origin,reason:'fallback'}});

  async function resolve(item:WorldItem,ctx:CollectionContext,last?:ReadonlySet<string>):Promise<ResolvedWork> {
    if (!autoSwitch && !primary?.detail) missing();
    let failure:WorldProviderError|undefined;
    for (const id of prioritize(details,last)) {
      ctx.signal.throwIfAborted();
      used.add(id);
      try {
        const candidate=await adapters[id]!.detail!(item,id===detail?ctx:fallbackContext(ctx));
        if (autoSwitch && platform!=='bilibili' && candidate.material.mediaKind==='video' && !candidate.media[0]?.urls.length) {
          throw new WorldProviderError('WORLD_PLAYBACK_UNAVAILABLE');
        }
        return {candidate,from:id};
      } catch (error) {
        if (!(error instanceof WorldProviderError) || !retryable(error)) throw error;
        failure=retryReason(failure,error);
        ctx.noteTokens?.delete(item.platformItemId);
      }
    }
    throw failure??missing();
  }

  async function preparePart(item:WorldItem, work:ResolvedWork, index:number, cached:boolean,
    ctx:CollectionContext, prepare:(urls:string[],budget:DownloadBudget)=>Promise<void>) {
    const {candidate,from}=work;
    const part=candidate.media[index]!;
    const budget={remaining:videoDownloadByteLimit};
    const tried=new Set<string>();
    let failure=new WorldProviderError('WORLD_PLAYBACK_UNAVAILABLE');
    // One byte budget and four distinct URL attempts across all suppliers.
    // Leave at least one address for each remaining route.
    const sources:Array<()=>Promise<string[]>>=[async()=>part.urls];
    const single=candidate.declaredParts===1 && candidate.media.length===1;
    for (const id of candidates.media) {
      if (id==='dataxapi' && !single) continue;
      const adapter=adapters[id];
      sources.push(async()=>{
        if (!adapter?.resolveMedia) missing();
        return adapter.resolveMedia(item,candidate,part,id===media?ctx:fallbackContext(ctx));
      });
    }
    if (index===0) {
      // Only a checked first segment may be recovered via a detail endpoint.
      // A cached search result can refresh from its own detail endpoint once.
      const refresh=cached && !media;
      for (const id of details) {
        if (used.has(id) || (!refresh && (id===from || id===media || (!autoSwitch && id!==fallback)))) continue;
        sources.push(async()=>{
          used.add(id);
          const origin={...ctx.origin,reason:refresh && id===detail?'refresh' as const:'fallback' as const};
          const next=await adapters[id]!.detail!({...item,candidate},{...ctx,origin});
          sameParts(candidate,next);
          return next.media[index]!.urls;
        });
      }
    }
    for (const [i,load] of sources.entries()) {
      ctx.signal.throwIfAborted();
      let urls:string[];
      try { urls=await load(); }
      catch (error) {
        if (!(error instanceof WorldProviderError) || !retryable(error)) throw error;
        failure=retryReason(failure,error);
        continue;
      }
      const remaining=sources.length-i-1;
      const count=remaining?Math.min(2,Math.max(1,4-tried.size-remaining)):4-tried.size;
      const unique=[...new Set(urls)].filter(url=>!tried.has(url)).slice(0,count);
      if (!unique.length) continue;
      unique.forEach(url=>tried.add(url));
      try { await prepare(unique,budget); return true; }
      catch (error) {
        if (!(error instanceof WorldProviderError) || !mediaFailure(error)) throw error;
        failure=retryReason(failure,error);
        ctx.signal.throwIfAborted();
        if (budget.remaining<=0) throw new WorldProviderError('WORLD_MEDIA_TOO_LARGE',true);
        if (tried.size>=4) break;
      }
    }
    throw failure;
  }

  return {
    cacheVersion,resolve,preparePart,videoOnly:providerOptions(platform).videoOnly,autoSwitch,
    searchVendors:autoSwitch?(details.length?searches:[]):undefined,
    async search(input:SearchInput, context:CollectionContext, vendor?:string) {
      const id=searches.find(v=>v===(vendor??(autoSwitch?searches[0]:search)));
      if (!id || !details.length || (!autoSwitch && !primary?.detail)) missing();
      const page=await adapters[id]!.search!(input,id===search?context:fallbackContext(context));
      return {...page,from:id};
    },
  };
}
