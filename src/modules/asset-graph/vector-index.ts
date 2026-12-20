import type { AppConfig } from '../../config/config.js';
import { BailianEmbeddingClient } from '../../integrations/embedding.js';
import { ManticoreClient } from '../../integrations/search-index/manticore.js';
import { CONTENT_ASSET_EMBEDDING_MODEL } from '../../lib/search-index/model-profile.js';
import { WorkGate } from '../../lib/work-gate.js';
import { MAX_ASSET_GRAPH_CONCURRENCY } from '../tasks/task-policy.js';
import { evidenceSnippets, type SemanticItem } from './matcher.js';

const table = 'huahuo_asset_graph_slots_v1';
const dimensions = 512;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;
export class GraphVectorError extends Error {
  constructor(readonly reason: 'GRAPH_VECTOR_RESPONSE_INVALID' | 'GRAPH_MANTICORE_NOT_CONFIGURED' | 'GRAPH_EMBEDDING_NOT_CONFIGURED') {
    super(reason);
  }
}
const invalid = () => new GraphVectorError('GRAPH_VECTOR_RESPONSE_INVALID');
export type IndexSource = {userId: string; assetId: string; version: string; generation: string};
type IndexHit = {assetId: string; version: string; generation: string; slot: number};
export type VectorHit = IndexHit & {distance: number};
export type KeywordHit = IndexHit;
export type IndexedVectors = {vectors: number[][]; keywordsIndexed: boolean};
export interface GraphVectorIndex {
  embed(items: SemanticItem[], signal: AbortSignal, onUsage?: (totalTokens: number) => void): Promise<number[][]>;
  write(source: IndexSource, vectors: number[][], items: SemanticItem[], signal: AbortSignal): Promise<void>;
  read(source: IndexSource, size: number, signal: AbortSignal): Promise<IndexedVectors>;
  nearest(source: IndexSource, vector: number[], signal: AbortSignal): Promise<VectorHit[]>;
  keywords(source: IndexSource, terms: string[], signal: AbortSignal): Promise<KeywordHit[]>;
  remove(generations: string[], signal: AbortSignal): Promise<void>;
}

// Generations are PG identity values; a delayed writer cannot replace a newer generation.
function ids(generation: string) {
  const first = Number(generation) * 3;
  if (first < 3 || !Number.isSafeInteger(first + 2)) throw invalid();
  return [first, first + 1, first + 2];
}
type Hit = {_id: number; _source: Record<string, unknown>; _knn_dist?: number};
const hitFields = ['user_id','asset_id','source_version','slot'];

function hitIdentity(source: IndexSource, {_id, _source: row}: Hit): IndexHit {
  const slot = row.slot;
  if (row.user_id !== source.userId || typeof row.asset_id !== 'string' || !uuid.test(row.asset_id)
    || row.asset_id === source.assetId || typeof row.source_version !== 'string' || !uuid.test(row.source_version)
    || typeof slot !== 'number' || !Number.isSafeInteger(_id) || _id < 3 || slot !== _id % 3) throw invalid();
  return {assetId: row.asset_id, version: row.source_version, generation: String(Math.floor(_id / 3)), slot};
}

export function graphVectorIndex(config: AppConfig): GraphVectorIndex {
  const gate = new WorkGate(2, MAX_ASSET_GRAPH_CONCURRENCY + 4);
  const client = config.manticore && new ManticoreClient(config.manticore, 'GRAPH_VECTOR');
  const store = () => {
    if (!client) throw new GraphVectorError('GRAPH_MANTICORE_NOT_CONFIGURED');
    return client;
  };
  const search = async (request: object, limit: number, signal: AbortSignal) => {
    const result = await gate.run(() => store().post('search', JSON.stringify({table, ...request, limit}), signal), signal) as {error?: unknown; timed_out?: boolean; hits?: {hits?: Hit[]}};
    if (result?.error || result?.timed_out || !Array.isArray(result?.hits?.hits) || result.hits.hits.length > limit)
      throw invalid();
    return result.hits.hits;
  };
  return {
    async embed(items, signal, onUsage) {
      const {embeddingBaseUrl:baseUrl, embeddingApiKey:apiKey, embeddingTimeoutMs:timeoutMs} = config.rag;
      if (!baseUrl || !apiKey) throw new GraphVectorError('GRAPH_EMBEDDING_NOT_CONFIGURED');
      return new BailianEmbeddingClient({baseUrl, apiKey, model: CONTENT_ASSET_EMBEDDING_MODEL,
        dimensions, requestDimensions: true, timeoutMs, maxRetries: 0}).embed(items.map(item => item.text), {signal, onUsage});
    },
    async write(source, vectors, items, signal) {
      const keys = ids(source.generation);
      const searchText = [...new Set(items.flatMap(evidenceSnippets))].join('\n');
      await gate.run(() => store().write(table, vectors.map((embedding, slot) => ({replace: {table, id: keys[slot],
        doc: {user_id: source.userId, asset_id: source.assetId, source_version: source.version, slot, embedding,
          // Asset-level words are indexed once, so multiple semantic slots do
          // not consume the keyword window or multiply document term frequency.
          search_text: slot === 0 ? searchText : ''}}})),
        vectors.length, signal), signal);
    },
    async read(source, size, signal) {
      const keys = ids(source.generation);
      const rows = await search({query: {bool: {must: [{in: {id: keys}}, {equals: {user_id: source.userId}}]}},
        _source: [...hitFields,'embedding','search_text']}, 3, signal);
      const vectors: number[][] = [];
      let keywordsIndexed = false;
      for (const {_id, _source: row} of rows) {
        const slot = row.slot;
        if (typeof slot !== 'number' || !Number.isInteger(slot) || slot < 0 || slot >= size || _id !== keys[slot]
          || row.user_id !== source.userId || row.asset_id !== source.assetId || row.source_version !== source.version
          || !Array.isArray(row.embedding) || row.embedding.length !== dimensions || !row.embedding.every(Number.isFinite)) throw invalid();
        vectors[slot] = row.embedding;
        if (slot === 0) keywordsIndexed = typeof row.search_text === 'string' && row.search_text.length > 0;
      }
      return rows.length === size ? {vectors, keywordsIndexed} : {vectors: [], keywordsIndexed: false};
    },
    async nearest(source, vector, signal) {
      // Three rows per live asset. Allow up to three distinct eligible assets downstream.
      const limit = 9;
      const rows = await search({knn: {field: 'embedding', query: vector, k: limit, prefilter: true, rescore: true, oversampling: 3},
        query: {bool: {must: [{equals: {user_id: source.userId}}], must_not: [{equals: {asset_id: source.assetId}}]}},
        _source: hitFields}, limit, signal);
      return rows.map(row => {
        const distance = row._knn_dist;
        if (typeof distance !== 'number' || !Number.isFinite(distance)) throw invalid();
        return {...hitIdentity(source, row), distance};
      });
    },
    async keywords(source, terms, signal) {
      if (!terms.length) return [];
      // Phrase matching also preserves contiguous CJK words in the n-gram
      // index. The terms come from the server's bounded word segmentation.
      const query = '@search_text (' + terms.map(term => '"' + term + '"').join(' | ') + ')';
      const rows = await search({
        query: {bool: {must: [{equals: {user_id: source.userId}}, {equals: {slot: 0}}, {query_string: query}],
          must_not: [{equals: {asset_id: source.assetId}}]}},
        _source: [...hitFields, 'search_text'],
      }, 3, signal);
      return rows.flatMap(row => {
        const match = hitIdentity(source, row);
        if (match.slot !== 0) throw invalid();
        const text = row._source.search_text;
        // Pre-upgrade rows do not yet have keyword content. On an old disk
        // chunk a CJK phrase can produce an empty full-text query.
        if (text === undefined || text === null || text === '') return [];
        if (typeof text !== 'string') throw invalid();
        return [match];
      });
    },
    async remove(generations, signal) {
      await gate.run(() => store().write(table, [{delete: {table, query: {in: {id: generations.flatMap(ids)}}}}], 0, signal), signal);
    },
  };
}
