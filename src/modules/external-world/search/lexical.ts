import { worldRecallLimits, type WorldRecallPort } from '../../../lib/search-index/world-recall.js';
import type { WorldReader } from '../read.js';
import { readCandidates, type EvidenceStats } from './evidence.js';
import { searchBudget, type WorldSearchPlan } from './policy.js';
import { selectCandidates, type Candidate } from './ranking.js';

export interface SearchStats extends EvidenceStats {
  queries: number;
  rawIds: number;
}

export async function recallCandidates(reader: WorldReader, recall: WorldRecallPort, plan: WorldSearchPlan,
  stats: SearchStats, signal: AbortSignal) {
  if (!plan.platforms.length || (plan.publishedBeforeMs !== undefined && plan.publishedBeforeMs <= 1)) {
    return {candidates:[],limited:false};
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
  const limited = more && (candidates.length < searchBudget.pool ||
    new Set(candidates.map(c=>c.head.article_id)).size < plan.limit);
  return {candidates,limited};
}
