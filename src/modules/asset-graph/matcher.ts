import type pg from 'pg';
import type { FastifyBaseLogger } from 'fastify';
import type { AppConfig } from '../../config/config.js';
import type { Scope } from '../identity/store.js';
import { kbEmbedding, kbTokenizer, knowledgeIndex, snapshotForSource } from '../kb/profile.js';
import { splitKnowledgeContent } from '../kb/split.js';
import type { KbSnapshot } from '../kb/types.js';
import type { HybridIndex, RecallFilter, SearchOptions, VectorPoint } from '../../lib/search-index/types.js';
import type { EmbeddingClient } from '../../integrations/embedding.js';
import { readJsonResponse } from '../../integrations/http-client.js';
import { traceHeaders } from '../../lib/trace.js';
import { drainWork } from '../../lib/work-gate.js';
import type { GraphMatch } from './candidates.js';

export interface GraphSearch {
  find(user: string, text: string, outlines: boolean, documents: RecallFilter | undefined, signal: AbortSignal):
    Promise<{outlinePoints: string[]; documentPoints: string[]}>;
  sync(user: string, id: string, revision: string, text: string, signal: AbortSignal): Promise<void>;
  close(): Promise<void>;
}
export const ASSET_OUTLINE_COLLECTION = 'asset_outlines';

export function graphSearch(config: AppConfig, pool: pg.Pool): GraphSearch {
  const documentSnapshot = snapshotForSource(config, 'content_asset', 'markdown');
  if (documentSnapshot.target.collection === ASSET_OUTLINE_COLLECTION)
    throw new Error('ASSET_OUTLINE_COLLECTION_CONFLICT');
  const outlineSnapshot = {
    ...documentSnapshot,
    target: {...documentSnapshot.target, collection: ASSET_OUTLINE_COLLECTION},
    assetMetadata: undefined,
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
  async function embed(texts: string[], kind: 'query' | 'document', signal: AbortSignal) {
    embedder ??= kbEmbedding(config, documentSnapshot);
    const vectors = await embedder.embed(texts, {signal, textType: kind});
    if (vectors.length !== texts.length) throw new Error('ASSET_GRAPH_EMBEDDING_INCOMPLETE');
    return vectors;
  }
  return {
    async find(user, text, outlines, documents, signal) {
      if (!outlines && !documents) return {outlinePoints: [], documentPoints: []};
      if (outlines) outlineIndex ??= openIndex(outlineSnapshot);
      if (documents) documentIndex ??= openIndex(documentSnapshot);
      const [vector] = await embed([text], 'query', signal);
      const options: SearchOptions = {scope: {userId: user, accountWide: true}, limit: 20, signal};
      const [outlineHits, documentHits] = await drainWork([
        outlines ? outlineIndex!.hybridSearch(vector!, text, {...options, groupBySource: true}) : Promise.resolve([]),
        documents ? documentIndex!.hybridSearch(vector!, text, {...options, filter: documents, groupBySource: true}) : Promise.resolve([]),
      ]);
      return {
        outlinePoints: outlineHits!.map(hit => hit.chunkKey),
        documentPoints: documentHits!.map(hit => hit.chunkKey),
      };
    },
    async sync(user, id, revision, text, signal) {
      const index = outlineIndex ??= openIndex(outlineSnapshot);
      if (!index.deleteAssetPoints) throw new Error('ASSET_OUTLINE_DELETE_UNAVAILABLE');
      const tokenizer = await kbTokenizer(outlineSnapshot);
      const {chunks} = await splitKnowledgeContent(text, 'hybrid', {tokenizer, signal});
      await index.deleteAssetPoints(user, id, {signal});

      const batchSize = outlineSnapshot.indexing.batchSize;
      for (let offset = 0; offset < chunks.length; offset += batchSize) {
        const batch = chunks.slice(offset, offset + batchSize);
        const vectors = await embed(batch.map(chunk => chunk.embeddingText), 'document', signal);
        const points: VectorPoint[] = batch.map((chunk, i) => ({
          id: `${id}:${revision}:${chunk.start}:${chunk.end}`,
          sourceId: id, userId: user, sourceType: 'asset_outline',
          content: chunk.content, embedding: vectors[i]!,
        }));
        await index.upsert(points, {signal});
      }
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
export class GraphAgentRequestError extends Error {
  constructor(readonly retryable: boolean, options?: ErrorOptions) {
    super(retryable ? 'ASSET_GRAPH_AGENT_UNAVAILABLE' : 'ASSET_GRAPH_AGENT_REJECTED', options);
  }
}
export function graphGenerator(config: AppConfig, logger?: FastifyBaseLogger): Generate {
  return async (body, scope, signal) => {
    if (!config.agentBaseUrl)
      throw new Error('ASSET_GRAPH_AGENT_UNAVAILABLE');
    const response = await fetch(new URL('/internal/v1/asset-graph', config.agentBaseUrl), {
      method: 'POST', redirect: 'error', signal, headers: traceHeaders({ 'content-type': 'application/json', 'x-trace-id': scope.traceId,
        'x-huahuo-user-id': scope.userId, 'x-huahuo-session-id': scope.sessionId, 'x-huahuo-auth-method': scope.authMethod ?? 'bearer' }), body: JSON.stringify(body)
    }).catch((cause: unknown) => {
      signal.throwIfAborted();
      throw new GraphAgentRequestError(true, { cause });
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new GraphAgentRequestError(response.status === 408 || response.status === 429 || response.status >= 500);
    }
    const result = await readJsonResponse(response, 8192) as Record<string, unknown>;
    const usage = result.usage as { input?: number; output?: number } | undefined;
    if (logger && usage && typeof usage.input === 'number' && typeof usage.output === 'number'
      && Number.isSafeInteger(usage.input) && Number.isSafeInteger(usage.output) && usage.input > 0 && usage.output >= 0) {
      const step = 'step' in body && body.step === 'extract' ? 'extract' : 'select';
      logger.info({ event: 'asset_graph.model_usage', step, inputTokens: usage.input, outputTokens: usage.output }, 'Asset graph usage');
    }
    return result;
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
export async function selectCandidates(phrases: string[], candidates: readonly GraphMatch[],
  generate: Generate, scope: Scope, signal: AbortSignal) {
  const compact = (list: string[], bytes: number) => list.map(v => excerpt(v, 40)).filter((_, i, all) => Buffer.byteLength(JSON.stringify(all.slice(0, i + 1))) <= bytes);
  const source = compact(phrases, 230);
  if (!source.length) return [];
  const chosenIds: string[] = [];
  const input: {excerpt: string}[] = [];
  for (const candidate of candidates.slice(0, 8)) {
    const passage = candidate.excerpt.replace(/\s+/gu, ' ').trim();
    const match = source.find(phrase => passage.includes(phrase));
    const start = match ? Math.max(0, passage.indexOf(match) - 24) : 0;
    const evidence = excerpt(passage.slice(start).replace(/^[\uDC00-\uDFFF]/u, ''), 240).trim();
    if (evidence.length < 2) continue;
    const row = {excerpt: evidence};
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
