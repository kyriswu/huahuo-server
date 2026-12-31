import type { CollectionRegistry } from '../../integrations/collection/registry.js';
import { WorldProviderError, type CollectionContext, type SearchInput, type WorldCandidate, type WorldItem } from '../../integrations/collection/types.js';
import type { Platform } from '../collection-config/plan.js';
import { defaultProviders, providerOptions, validProviders, type CollectionVendor } from '../data-providers/collection.js';
import { videoDownloadByteLimit, type DownloadBudget } from '../tasks/video-download.js';

export interface ResolvedWork {
  candidate:WorldCandidate;
  from:CollectionVendor;
}

function policy(platform:Platform, raw:unknown) {
  // Unchanged defaults are omitted from runtime_configuration.
  const selected = raw ?? defaultProviders(platform);
  if (!validProviders(platform,selected)) throw new WorldProviderError('WORLD_ROUTE_INVALID',true);
  return {...selected};
}

export function searchRevision(platform:Platform, raw:unknown) {
  return ['world-v2',platform,policy(platform,raw).search].join(':');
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

function sameParts(expected:WorldCandidate, next:WorldCandidate) {
  if (expected.material.mediaKind!==next.material.mediaKind || expected.mediaKey!==next.mediaKey ||
      expected.media.length!==next.media.length || expected.media.some((part,i)=>part.id!==next.media[i]?.id)) {
    throw new WorldProviderError('WORLD_MEDIA_CHANGED',true);
  }
}

// A search page and a leased work each take one immutable snapshot. No global mutable selection.
export function collectionRoute({adapters}:CollectionRegistry, platform:Platform, raw:unknown) {
  const {search,detail,fallback,media} = policy(platform,raw);
  const primary = adapters[detail];
  const backup = fallback && adapters[fallback];
  const stream = media && adapters[media];
  // Bilibili entries created before nested identity checks lack the source declarations.
  const cacheVersion = JSON.stringify([platform==='bilibili'?'bilibili-v2':platform,search,detail,fallback,media]);

  async function resolve(item:WorldItem, ctx:CollectionContext):Promise<ResolvedWork> {
    if (!primary?.detail) missing();
    try {
      return {candidate:await primary.detail(item,ctx),from:detail};
    } catch (error) {
      if (!backup?.detail || !temporaryDetailFailure(error)) throw error;
      ctx.signal.throwIfAborted();
      return {candidate:await backup.detail(item,{...ctx,origin:{...ctx.origin,reason:'fallback'}}),from:backup.id};
    }
  }

  async function preparePart(item:WorldItem, work:ResolvedWork, index:number, cached:boolean,
    ctx:CollectionContext, prepare:(urls:string[],budget:DownloadBudget)=>Promise<void>) {
    const {candidate,from} = work;
    const part = candidate.media[index]!;
    const budget = {remaining:videoDownloadByteLimit};
    const tried = new Set<string>();
    let failure = new WorldProviderError('WORLD_PLAYBACK_UNAVAILABLE');

    // One budget across embedded, refreshed and independently resolved sources.
    // Only a media error may advance to the next source, never an ASR or access error.
    const attempt = async (urls:string[], reserve:boolean) => {
      const unique = [...new Set(urls)].filter(url=>!tried.has(url)).slice(0,Math.min(reserve?2:4,4-tried.size));
      if (!unique.length) return;
      unique.forEach(url=>tried.add(url));
      try { await prepare(unique,budget); return true; }
      catch (error) {
        if (!(error instanceof WorldProviderError) || !mediaFailure(error)) throw error;
        failure = error;
        ctx.signal.throwIfAborted();
        if (budget.remaining<=0) throw new WorldProviderError('WORLD_MEDIA_TOO_LARGE',true);
      }
    };

    const canUseBackup = backup?.detail && backup.id!==from && backup.id!==media && index===0;
    const embedded = await attempt(part.urls,!!stream || cached || !!canUseBackup);
    if (embedded!==undefined) return embedded;

    if (stream?.resolveMedia) {
      try {
        const urls = await stream.resolveMedia(item,candidate,part,ctx);
        const result = await attempt(urls,!!canUseBackup);
        if (result!==undefined) return result;
      } catch (error) {
        if (!canUseBackup || (!mediaFailure(error) && !temporaryDetailFailure(error))) throw error;
      }
    } else if (media && !stream) missing();

    // Search hits can carry short-lived URLs. Refresh from the selected detail
    // provider once. Do not request the same directory again for every part.
    const refresh = cached && !stream && index===0;
    if (refresh && tried.size<4) {
      const next = await resolve({...item,candidate},{...ctx,origin:{...ctx.origin,reason:'refresh'}});
      sameParts(candidate,next.candidate);
      const result = await attempt(next.candidate.media[index]!.urls,!!canUseBackup);
      if (result!==undefined) return result;
      if (next.from===fallback) throw failure;
    }
    if (canUseBackup && backup?.detail && tried.size<4) {
      const next = await backup.detail({...item,candidate},{...ctx,origin:{...ctx.origin,reason:'fallback'}});
      sameParts(candidate,next);
      const result = await attempt(next.media[index]!.urls,false);
      if (result!==undefined) return result;
    }
    throw failure;
  }

  return {
    cacheVersion, resolve, preparePart, videoOnly:providerOptions(platform).videoOnly,
    async search(input:SearchInput, context:CollectionContext) {
      const source = adapters[search];
      if (!source?.search || !primary?.detail) missing();
      return source.search(input,context);
    },
    searchVendor:search,
  };
}
