import type { AppConfig } from '../../config/config.js';
import { SearchIndexError } from '../../lib/search-index/types.js';
import { worldRecallLimits, worldToken, type WorldHit, type WorldLexicalPlan,
  type WorldRecallPort } from '../../lib/search-index/world-recall.js';
import { ManticoreClient } from './manticore.js';
import { worldTables } from './world.js';

// The same title accompanies short captions and long transcripts. Limit the length penalty.
const ranker = "expr('1000000*BM25F(1.2,0.25,{title_terms=2,topic_terms=1,heading_terms=1,body_terms=1})')";
const invalid = () => new SearchIndexError('WORLD_RECALL_RESPONSE_INVALID');
type Response = {
  timed_out?: unknown; warning?: unknown; error?: unknown;
  hits?: {total?: number; total_relation?: string; hits?: Array<{_id: number; _score: number}>};
};

// Top-K is intentionally a prefix. Exact-by-ID recovery keeps its own stricter decoder.
function decode(value: unknown, window: number) {
  const result = value as Response | undefined;
  const {hits, total, total_relation: relation} = result?.hits ?? {};
  if (result?.timed_out !== false || result.warning || result.error || !Array.isArray(hits) ||
      total === undefined || !Number.isSafeInteger(total) || total < hits.length || hits.length > window ||
      (relation !== 'eq' && relation !== 'gte') ||
      (relation === 'eq' && hits.length !== Math.min(window, total)) ||
      (relation === 'gte' && hits.length !== window)) throw invalid();

  const seen = new Set<number>();
  const rows: WorldHit[] = [];
  for (const hit of hits) {
    const previous = rows.at(-1);
    if (!hit || !Number.isSafeInteger(hit._id) || hit._id < 1 || seen.has(hit._id) ||
        !Number.isFinite(hit._score) || hit._score < 0 ||
        (previous && (previous.weight < hit._score ||
          (previous.weight === hit._score && previous.chunkId >= hit._id)))) throw invalid();
    seen.add(hit._id);
    rows.push({chunkId:hit._id, weight:hit._score, rank:rows.length+1});
  }
  return {hits:rows, hasMore:relation === 'gte' || total > rows.length};
}

export class ManticoreWorldRecall implements WorldRecallPort {
  private readonly client: ManticoreClient;
  constructor(config: NonNullable<AppConfig['manticore']>) {
    this.client = new ManticoreClient(config, 'WORLD');
  }

  async search(plan: WorldLexicalPlan, window: number, signal: AbortSignal) {
    signal.throwIfAborted();
    const {terms, platforms, publishedFromMs: from, publishedBeforeMs: before} = plan;
    if (!Number.isSafeInteger(window) || window < 1 || window > worldRecallLimits.max ||
        !terms.length || terms.length > worldRecallLimits.terms || !terms.every(t => worldToken.test(t)) ||
        !platforms.length) throw new SearchIndexError('WORLD_RECALL_INPUT_INVALID');
    const must: object[] = [
      {match:{'title_terms,topic_terms,body_terms':{query:terms.join(' '), operator:'or'}}},
      {in:{platform:platforms}},
    ];
    if (from !== undefined || before !== undefined) {
      must.push({range:{published_ms:{gte:Math.max(1, from ?? 1), lt:before}}});
    }
    const response = await this.client.post('search', JSON.stringify({
      table:worldTables.chunks, query:{bool:{must}}, _source:['article_id'],
      // Frequent ICU tokens must not penalize a title for matching more of the question.
      limit:window, options:{max_matches:Math.max(64,window), cutoff:0, idf:'plain', ranker},
      sort:[{_score:'desc'},{id:'asc'}],
    }), signal);
    return decode(response,window);
  }
}
