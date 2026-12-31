import { redirectWorkId } from '../platform-content/work-id.js';
import { platforms, type Platform } from '../../modules/collection-config/plan.js';
import type { CollectionVendor } from '../../modules/data-providers/collection.js';
import type { TechnicalOutcome } from '../data-providers/health.js';

export interface WorldItem {
  platform: Platform;
  platformItemId: string;
  sourceUrl: string;
  candidate?: WorldCandidate;
}

export interface WorldMaterial {
  title: string;
  description: string;
  author: string;
  coverUrl: string;
  mediaKind: string;
  topics: string[];
  publishedMs: number;
  parts: Array<{part: 'body' | 'subtitle' | 'transcript'; origin: 'platform' | 'asr'; text: string}>;
  accessMode: 'public';
}

export type Row = Record<string, unknown>;
export type Card = Omit<WorldItem, 'platform'>;
export interface SearchInput {
  scanId?:string;
  retry?:boolean;
  platform:Platform; tagId:string; keyword:string; page:number; offset:number; limit:number; cursor?:string;
}
export interface SearchResult {
  items:Card[]; hasMore:boolean; cursor?:string; rawCount?:number;
}

// URLs and the opaque media key only live in the worker or its encrypted cache.
export interface MediaPart { id:string; urls:string[] }
export interface WorldCandidate {
  material:WorldMaterial;
  media:MediaPart[];
  mediaKey?:string;
  // A single returned page does not establish the total number of parts.
  declaredParts?:number;
}
export interface CallOrigin {
  topicId?:string;
  articleId?:string;
  page?:number;
  reason?:'regular'|'retry'|'refresh'|'fallback';
}
export interface CallResult {
  dataXBilling?:'billable'|'free'|'unknown';
  httpStatus?:number;
  vendorCode?:number;
  elapsedMs:number;
  outcome:'success'|'failed'|'restricted'|'cancelled';
}
export type StartCall = (request:CallOrigin & {provider:CollectionVendor;path:string;method:'GET'|'POST'}) =>
  Promise<(result:CallResult)=>Promise<void>>;
export interface CollectionContext {
  // The target has already passed identity, type and access checks on this lease.
  verifiedNote?:{videoId?:string};
  idempotencyScope?:string;
  acquireEndpoint?:(id:string)=>Promise<{waitMs:number}|{
    finish:(outcome:TechnicalOutcome,retryAfterMs?:number)=>Promise<void>;
  }>;
  signal:AbortSignal;
  beforeRequest?:()=>Promise<void>;
  startCall?:StartCall;
  origin?:CallOrigin;
  // Per request only. Never attach a token to a returned card, material or playback candidate.
  noteTokens?:Map<string,string>;
}
export interface CollectionAdapter {
  readonly id:CollectionVendor;
  search?(input:SearchInput, context:CollectionContext):Promise<SearchResult>;
  detail?(item:WorldItem, context:CollectionContext):Promise<WorldCandidate>;
  resolveMedia?(item:WorldItem, candidate:WorldCandidate, part:MediaPart, context:CollectionContext):Promise<string[]>;
}

export class WorldProviderError extends Error {
  constructor(readonly code: string, readonly blocked = false, readonly retryAfterMs?:number) { super(code); }
}

const invalid = () => new WorldProviderError('WORLD_SOURCE_INVALID', true);

const workPaths = {
  bilibili: /^\/video\/[^/]+\/?$/u,
  douyin: /^\/(?:video|note|slides)\/[^/]+\/?$/u,
  xiaohongshu: /^\/(?:explore|discovery\/item)\/[^/]+\/?$/u,
};

// Only direct works on known hosts are eligible. Never resolve a provider's short link here.
export function canonicalWorkUrl({platform, platformItemId, sourceUrl}: WorldItem): string {
  if (!platforms.includes(platform) || typeof platformItemId !== 'string' || !platformItemId ||
      platformItemId.length > 128 || typeof sourceUrl !== 'string' || sourceUrl.length > 2048) throw invalid();
  const url = URL.parse(sourceUrl);
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.port || !workPaths[platform].test(url.pathname)) throw invalid();
  if (platform==='bilibili' && /^[1-9]\d{0,19}$/u.test(platformItemId)) {
    if (url.hostname!=='www.bilibili.com' || url.pathname!=='/video/av'+platformItemId) throw invalid();
    return url.origin + url.pathname;
  }
  try {
    if (redirectWorkId(platform, url) !== platformItemId) throw invalid();
  } catch { throw invalid(); }
  // Drop tracking, temporary credentials, and fragments before persisting the public URL.
  return url.origin + url.pathname.replace(/\/$/u, '');
}
