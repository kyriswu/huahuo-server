import type pg from 'pg';
import type { AppConfig } from '../../config/config.js';
import type { Scope } from '../identity/store.js';
import { kbEmbedding, knowledgeIndex, snapshotForSource } from '../kb/profile.js';
import type { KbSnapshot } from '../kb/types.js';
import type { AssetIndexMetadata, HybridIndex, RecallFilter, SearchOptions, VectorPoint } from '../../lib/search-index/types.js';
import type { EmbeddingClient } from '../../integrations/embedding.js';
import { readJsonResponse } from '../../integrations/http-client.js';
import { traceHeaders } from '../../lib/trace.js';
import { drainWork } from '../../lib/work-gate.js';

export interface GraphSearch {
  find(user: string, text: string, outlines: boolean, documents: RecallFilter | undefined, signal: AbortSignal):
    Promise<{outlineIds: string[]; documentPoints: string[]}>;
  sync(user: string, id: string, text: string, signal: AbortSignal, metadata?: AssetIndexMetadata): Promise<void>;
  close(): Promise<void>;
}
export function graphSearch(config: AppConfig, pool: pg.Pool): GraphSearch {
  const documentSnapshot = snapshotForSource(config, 'content_asset', 'markdown');
  const outlineSnapshot = {
    ...documentSnapshot,
    target: {...documentSnapshot.target, collection: config.kb.contentAssetCollection + '_graph_v1'},
    rules: {...documentSnapshot.rules, maxChars: 512},
  };
  const graphConfig = {...config, milvus: {...config.milvus,
    workerConcurrency: Math.min(2, config.milvus.workerConcurrency ?? 2),
    denseCandidates: Math.min(20, config.milvus.denseCandidates),
    bm25Candidates: Math.min(20, config.milvus.bm25Candidates),
  }};
  let outlineIndex: HybridIndex | undefined, documentIndex: HybridIndex | undefined;
  let embedder: EmbeddingClient | undefined;
  function openIndex(snapshot: KbSnapshot) {
    const index = knowledgeIndex(graphConfig, snapshot, undefined, pool);
    if (index.kind !== 'hybrid') throw new Error('ASSET_GRAPH_INDEX_UNAVAILABLE');
    return index;
  }
  async function embed(text: string, kind: 'query' | 'document', signal: AbortSignal) {
    embedder ??= kbEmbedding(config, documentSnapshot);
    const [vector] = await embedder.embed([text], {signal, textType: kind});
    if (!vector) throw new Error('ASSET_GRAPH_EMBEDDING_EMPTY');
    return vector;
  }
  return {
    async find(user, text, outlines, documents, signal) {
      if (!outlines && !documents) return {outlineIds: [], documentPoints: []};
      if (outlines) outlineIndex ??= openIndex(outlineSnapshot);
      if (documents) documentIndex ??= openIndex(documentSnapshot);
      const vector = await embed(text, 'query', signal);
      const options: SearchOptions = {scope: {userId: user, accountWide: true}, limit: 20, signal};
      const [outlineHits, documentHits] = await drainWork([
        outlines ? outlineIndex!.hybridSearch(vector, text, options) : Promise.resolve([]),
        documents ? documentIndex!.hybridSearch(vector, text, {...options, filter: documents, groupBySource: true}) : Promise.resolve([]),
      ]);
      return {
        outlineIds: outlineHits!.map(hit => hit.chunkKey),
        documentPoints: documentHits!.map(hit => hit.chunkKey),
      };
    },
    async sync(user, id, text, signal, metadata) {
      const index = outlineIndex ??= openIndex(outlineSnapshot);
      if (!text) {
        await index.deletePoints([id], {signal});
        return;
      }
      const vector = await embed(text, 'document', signal);
      const point: VectorPoint = { id, sourceId: id, userId: user, sourceType: 'asset_graph', content: text, embedding: vector, assetMetadata: metadata };
      await index.upsert([point], { signal });
    },
    async close() { await Promise.all([outlineIndex?.close(), documentIndex?.close()]); },
  };
}
export function excerpt(value: string, bytes: number) {
  let used = 0;
  const parts: string[] = [];
  for (const c of value) {
    used += Buffer.byteLength(c);
    if (used > bytes)
      break;
    parts.push(c);
  }
  return parts.join('');
}
type Generate = (body: object, scope: Scope, signal: AbortSignal) => Promise<Record<string, unknown>>;
export function graphGenerator(config: AppConfig): Generate {
  return async (body, scope, signal) => {
    if (!config.agentBaseUrl)
      throw new Error('ASSET_GRAPH_AGENT_UNAVAILABLE');
    const response = await fetch(new URL('/internal/v1/asset-graph', config.agentBaseUrl), {
      method: 'POST', redirect: 'error', signal, headers: traceHeaders({ 'content-type': 'application/json', 'x-trace-id': scope.traceId,
        'x-huahuo-user-id': scope.userId, 'x-huahuo-session-id': scope.sessionId, 'x-huahuo-auth-method': scope.authMethod ?? 'bearer' }), body: JSON.stringify(body)
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(response.status === 429 ? 'ASSET_GRAPH_RATE_LIMITED' : 'ASSET_GRAPH_AGENT_FAILED');
    }
    return await readJsonResponse(response, 8192) as Record<string, unknown>;
  };
}
export async function extractPhrases(value: string, generate: Generate, scope: Scope, signal: AbortSignal) {
  const normalized = value.replace(/[#*_`>]+/gu, ' ').replace(/\s+/gu, ' ').trim();
  if (!normalized || !/[\p{L}\p{N}]{2}/u.test(normalized))
    return [];
  // Spread the one bounded request across the accepted source window.
  const chars = Array.from(normalized), sections: string[] = [];
  for (let n = 0; n < 4; n++)
    sections.push(excerpt(chars.slice(Math.floor(chars.length * n / 4), Math.floor(chars.length * (n + 1) / 4)).join(''), 800));
  const text = Buffer.byteLength(normalized) <= 3200 ? normalized : sections.join('\n').trim();
  const result = await generate({ step: 'extract', text }, scope, signal);
  if (!Array.isArray(result.keyphrases) || result.keyphrases.length > 8 || result.keyphrases.some(v => typeof v !== 'string' || v.length > 48))
    throw new Error('ASSET_GRAPH_INVALID_PHRASES');
  return [...new Set((result.keyphrases as string[]).map(v => v.trim()).filter(v => v.length >= 2 && text.includes(v)))];
}
export async function selectCandidates(phrases: string[], candidates: {
  asset_id: string; phrases: string[]; excerpt?: string;
}[], generate: Generate, scope: Scope, signal: AbortSignal) {
  const compact = (list: string[], bytes: number) => list.map(v => excerpt(v, 40)).filter((_, i, all) => Buffer.byteLength(JSON.stringify(all.slice(0, i + 1))) <= bytes);
  const source = compact(phrases, 230);
  if (!source.length) return [];
  const chosenIds: string[] = [];
  const input: Array<string[] | {excerpt: string}> = [];
  for (const candidate of candidates.slice(0, 8)) {
    const passage = candidate.excerpt?.replace(/\s+/gu, ' ').trim();
    const match = passage && source.find(phrase => passage.includes(phrase));
    const start = match ? Math.max(0, passage!.indexOf(match) - 24) : 0;
    const evidence = passage && excerpt(passage.slice(start).replace(/^[\uDC00-\uDFFF]/u, ''), 240).trim();
    const row = evidence && evidence.length >= 2 ? {excerpt: evidence} : compact(candidate.phrases, 140);
    if (Array.isArray(row) && !row.length) continue;
    // Stay below the Agent's 2,048-byte input gate after prompts and request framing.
    if (Buffer.byteLength(JSON.stringify({phrases: source, candidates: [...input, row]})) > 1500) continue;
    input.push(row);
    chosenIds.push(candidate.asset_id);
  }
  if (!input.length) return [];
  const result = await generate({step: 'select', phrases: source, candidates: input}, scope, signal);
  if (!Array.isArray(result.selected) || result.selected.length > 5 || result.selected.some(i => !Number.isInteger(i) || i < 0 || i >= chosenIds.length)
    || new Set(result.selected).size !== result.selected.length)
    throw new Error('ASSET_GRAPH_INVALID_SELECTION');
  return (result.selected as number[]).map(i => chosenIds[i]!);
}
