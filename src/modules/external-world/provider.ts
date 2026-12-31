import { open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { canonicalWorkUrl, WorldProviderError, type WorldItem, type WorldMaterial,
  type SearchInput, type SearchResult } from '../../integrations/collection/types.js';
import { digest } from '../../lib/crypto.js';
import { platforms, type Platform } from '../collection-config/plan.js';
import type { Lease } from './ledger.js';

export { canonicalWorkUrl, WorldProviderError, type WorldItem, type WorldMaterial };

interface WorldPage extends SearchResult {
  // Only the originating worker holds the signed URLs. Never persist them in scan_state.
  cacheSelected?(newIds: readonly string[], acceptedIds?: readonly string[]): Promise<void>;
}

export interface WorldProvider {
  readonly platforms: readonly Platform[];
  readonly revision?: string;
  searchRevision?(platform:Platform, providers:unknown):string;
  prepareSearch?(key:string):Promise<ReadonlySet<string>>;
  searchVendors?(platform:Platform, providers:unknown, last:ReadonlySet<string>):string[]|undefined;
  list(input: SearchInput, signal: AbortSignal, providers?:unknown, vendor?:string): Promise<WorldPage>;
  detail(item: WorldItem, signal: AbortSignal, lease?: Lease): Promise<WorldMaterial>;
  /** Remote providers guard each billable operation, including cache hits and retries. */
  readonly remote?: boolean;
}

const invalid = () => new WorldProviderError('WORLD_SOURCE_INVALID', true);
const tagIdPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u;
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
  return value as Record<string, unknown>;
}

function string(value: unknown, limit = 4 * 1024 * 1024): string {
  if (value === undefined) return '';
  if (typeof value !== 'string' || value.includes('\0') || /\p{Surrogate}/u.test(value) || value.length > limit) throw invalid();
  return value;
}

function material(row: Record<string, unknown>): WorldMaterial {
  if (row.accessMode !== 'public') throw new WorldProviderError('WORLD_SOURCE_UNAUTHORIZED', true);
  const title = string(row.title, 4096), description = string(row.description);
  const author = string(row.author, 1024), coverUrl = string(row.coverUrl, 2048);
  if (coverUrl) {
    const url = URL.parse(coverUrl);
    if (!url || url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash) throw invalid();
  }
  const publishedMs = row.publishedMs === undefined ? 0 : row.publishedMs;
  if (typeof publishedMs !== 'number' || !Number.isSafeInteger(publishedMs) || publishedMs < 0) throw invalid();
  const topics = row.topics === undefined ? [] : row.topics;
  if (!Array.isArray(topics) || topics.length > 256 || topics.some(t => !string(t, 256).trim())) throw invalid();
  const parts: WorldMaterial['parts'] = [];
  const {mediaKind} = row;
  const body = string(row.body), subtitle = string(row.subtitle), transcript = string(row.transcript);
  if (mediaKind === 'article' && !subtitle && !transcript) {
    if (body.trim()) parts.push({part:'body', origin:'platform', text:body});
  } else if (mediaKind === 'video' && !body) {
    if (subtitle.trim()) parts.push({part:'subtitle', origin:'platform', text:subtitle});
    else if (transcript.trim()) parts.push({part:'transcript', origin:'asr', text:transcript});
  } else throw invalid();
  if (!title.trim() && !description.trim() && !parts.length) throw invalid();
  return {title, description, author, coverUrl, mediaKind, topics:[...topics], publishedMs, parts, accessMode:'public'};
}

/** Explicitly licensed, immutable input for one provider instance. No arbitrary network or media fetches. */
export function authorizedWorldProvider(input: unknown): WorldProvider {
  const feed = record(input);
  if (feed.authorized !== true) throw new WorldProviderError('WORLD_SOURCE_UNAUTHORIZED', true);
  if (!Array.isArray(feed.items) || feed.items.length > 10_000) throw invalid();
  const works = new Map<string, WorldMaterial>();
  const byTopic = new Map<string, Omit<WorldItem, 'platform'>[]>();
  for (const value of feed.items) {
    const row = record(value);
    const platform = row.platform as Platform;
    const platformItemId = string(row.platformItemId, 128);
    const sourceUrl = canonicalWorkUrl({platform, platformItemId, sourceUrl:string(row.sourceUrl, 2048)});
    const key = platform + ':' + platformItemId;
    if (works.has(key) || !Array.isArray(row.tagIds) || !row.tagIds.length || row.tagIds.length > 1000) throw invalid();
    works.set(key, material(row));
    for (const id of new Set(row.tagIds)) {
      if (typeof id !== 'string' || !tagIdPattern.test(id)) throw invalid();
      const topic = platform + ':' + id;
      const items = byTopic.get(topic) ?? [];
      items.push({platformItemId, sourceUrl});
      byTopic.set(topic, items);
    }
  }
  return {
    platforms: [...platforms],
    revision: digest(JSON.stringify(feed.items)),
    async list({platform, tagId, offset, limit}, signal) {
      signal.throwIfAborted();
      const items = byTopic.get(platform + ':' + tagId) ?? [];
      return {items:structuredClone(items.slice(offset, offset + limit)), hasMore:offset + limit < items.length};
    },
    async detail(item, signal) {
      signal.throwIfAborted();
      // The recorded first link may use a different approved hostname than the new list.
      canonicalWorkUrl(item);
      const work = works.get(item.platform + ':' + item.platformItemId);
      if (!work) throw new WorldProviderError('WORLD_SOURCE_UNAUTHORIZED', true);
      return structuredClone(work);
    },
  };
}

export async function loadWorldProvider(path?: string): Promise<WorldProvider | undefined> {
  if (!path) return;
  if (!isAbsolute(path)) throw invalid();
  try {
    const file = await open(path, 'r');
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > 8 * 1024 * 1024) throw invalid();
      const bytes = Buffer.alloc(stat.size + 1);
      const {bytesRead} = await file.read(bytes);
      if (bytesRead !== stat.size) throw invalid();
      const json = new TextDecoder('utf-8', {fatal:true}).decode(bytes.subarray(0, bytesRead));
      return authorizedWorldProvider(JSON.parse(json));
    } finally {
      await file.close();
    }
  } catch (error) {
    if (error instanceof WorldProviderError) throw error;
    throw new WorldProviderError('WORLD_SOURCE_UNAVAILABLE');
  }
}
