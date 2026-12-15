import type pg from 'pg';
import type { AppConfig } from '../../config/config.js';
import type { Scope } from '../identity/store.js';
import { kbEmbedding, knowledgeIndex, snapshotForSource } from '../kb/profile.js';
import type { AssetIndexMetadata, HybridIndex, VectorPoint } from '../../lib/search-index/types.js';
import type { EmbeddingClient } from '../../integrations/embedding.js';
import { readJsonResponse } from '../../integrations/http-client.js';
import { traceHeaders } from '../../lib/trace.js';
export interface GraphSearch {
  find(user: string, text: string, signal: AbortSignal): Promise<string[]>;
  sync(user: string, id: string, text: string, signal: AbortSignal, metadata?: AssetIndexMetadata): Promise<void>;
  close(): Promise<void>;
}
export function graphSearch(config: AppConfig, pool: pg.Pool): GraphSearch {
  // Separate collection and operation budget. Only the published phrases enter this index.
  let index: HybridIndex | undefined, embedding: EmbeddingClient | undefined;
  function clients() {
    if (!index || !embedding) {
      const snapshot = snapshotForSource(config, 'content_asset', 'markdown');
      snapshot.target = { ...snapshot.target, collection: config.kb.contentAssetCollection + '_graph_v1' };
      snapshot.rules = { ...snapshot.rules, maxChars: 512 };
      const graphConfig = { ...config, milvus: { ...config.milvus,
          workerConcurrency: Math.min(2, config.milvus.workerConcurrency ?? 2),
          denseCandidates: Math.min(20, config.milvus.denseCandidates),
          bm25Candidates: Math.min(20, config.milvus.bm25Candidates) } };
      const created = knowledgeIndex(graphConfig, snapshot, undefined, pool);
      if (created.kind !== 'hybrid')
        throw new Error('ASSET_GRAPH_INDEX_UNAVAILABLE');
      embedding = kbEmbedding(config, snapshot);
      index = created;
    }
    return { index, embedding };
  }
  return {
    async find(user, text, signal) {
      const { index, embedding } = clients();
      const [vector] = await embedding.embed([text], { signal, textType: 'query' });
      if (!vector)
        throw new Error('ASSET_GRAPH_EMBEDDING_EMPTY');
      return (await index.hybridSearch(vector, text, { scope: { userId: user, accountWide: true }, limit: 20, signal })).map(h => h.chunkKey);
    },
    async sync(user, id, text, signal, metadata) {
      const { index, embedding } = clients();
      if (!text) {
        await index.deletePoints([id], { signal });
        return;
      }
      const [vector] = await embedding.embed([text], { signal, textType: 'document' });
      if (!vector)
        throw new Error('ASSET_GRAPH_EMBEDDING_EMPTY');
      const point: VectorPoint = { id, sourceId: id, userId: user, sourceType: 'asset_graph', content: text, embedding: vector, assetMetadata: metadata };
      await index.upsert([point], { signal });
    },
    async close() { await index?.close(); },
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
  asset_id: string;
  phrases: string[];
}[], generate: Generate, scope: Scope, signal: AbortSignal) {
  const compact = (list: string[], bytes: number) => list.map(v => excerpt(v, 40)).filter((_, i, all) => Buffer.byteLength(JSON.stringify(all.slice(0, i + 1))) <= bytes);
  const source = compact(phrases, 230), rows = candidates.slice(0, 8).map(c => ({ ...c, phrases: compact(c.phrases, 140) })).filter(c => c.phrases.length);
  if (!source.length || !rows.length)
    return [];
  const result = await generate({ step: 'select', phrases: source, candidates: rows.map(c => c.phrases) }, scope, signal);
  if (!Array.isArray(result.selected) || result.selected.length > 5 || result.selected.some(i => !Number.isInteger(i) || i < 0 || i >= rows.length)
    || new Set(result.selected).size !== result.selected.length)
    throw new Error('ASSET_GRAPH_INVALID_SELECTION');
  return (result.selected as number[]).map(i => rows[i]!.asset_id);
}
