import { worldRecallLimits, type WorldRecallPort } from '../../../lib/search-index/world-recall.js';
import type { WorldReader } from '../read.js';
import type { WorldSearchResult } from './contracts.js';
import { hydrate, readCandidates, type EvidenceStats } from './evidence.js';
import { searchBudget, type WorldSearchPlan } from './policy.js';
import { groupEvidence, selectCandidates, type Candidate } from './ranking.js';

export interface SearchStats extends EvidenceStats {
  queries: number;
  rawIds: number;
}

function response(items: WorldSearchResult['items'], stopReason: WorldSearchResult['stopReason']): WorldSearchResult {
  return {requestedStrategy:'direct',executedStrategy:'direct',scoringRounds:0,expansionRounds:0,
    status:stopReason==='direct' ? 'ok' : stopReason==='no_hits' ? 'empty' : 'partial', stopReason,items};
}

export async function directSearch(reader: WorldReader, recall: WorldRecallPort, plan: WorldSearchPlan,
  stats: SearchStats, signal: AbortSignal): Promise<WorldSearchResult> {
  if (!plan.platforms.length || (plan.publishedBeforeMs !== undefined && plan.publishedBeforeMs <= 1)) {
    return response([],'no_hits');
  }
  const visited = new Set<number>();
  const byId = new Map<number,Candidate>();
  let more = false;
  let candidates: Candidate[] = [];
  for (const window of [worldRecallLimits.first, worldRecallLimits.max]) {
    signal.throwIfAborted();
    stats.queries++;
    const page = await recall.search(plan,window,signal);
    const fresh = page.hits.filter(hit => !visited.has(hit.chunkId)).slice(0,worldRecallLimits.max-visited.size);
    for (const hit of fresh) visited.add(hit.chunkId);
    stats.rawIds = visited.size;
    more = page.hasMore || page.hits.some(hit=>!visited.has(hit.chunkId));
    for (const candidate of await readCandidates(reader,fresh,plan,stats,signal)) {
      byId.set(candidate.hit.id,candidate);
    }
    // Prefixes can shift during ingestion. Follow only the latest prefix and never exceed the ID budget.
    const ranked = page.hits.flatMap(hit => {
      const known = byId.get(hit.chunkId);
      return known ? [{...known,rank:hit.rank}] : [];
    });
    candidates = selectCandidates(ranked,plan.limit);
    if (!more || (candidates.length === searchBudget.pool &&
        new Set(candidates.map(c=>c.head.article_id)).size >= plan.limit)) break;
  }

  signal.throwIfAborted();
  // Direct retrieval knows the final work order before reading any text.
  const works = new Set<number>();
  const selected = candidates.filter(({hit}) => {
    if (works.size < plan.limit) works.add(hit.article_id);
    return works.has(hit.article_id);
  });
  const verified = await hydrate(reader,selected,stats,signal);
  signal.throwIfAborted();
  const items = groupEvidence(verified);
  if (stats.changed || stats.incompatible) return response(items,'index_changed');
  if (more && (items.length < plan.limit || candidates.length < searchBudget.pool)) return response(items,'window_limit');
  return response(items, items.length ? 'direct' : 'no_hits');
}
