import { Type, type Static } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import type { AppConfig } from '../../config/config.js';
import { digest } from '../../lib/crypto.js';
import { SearchIndexError } from '../../lib/search-index/types.js';
import { ServiceHttpError } from '../http-client.js';
import { ManticoreClient } from './manticore.js';

export const worldTables = {
  articles: 'world_articles_v1',
  blocks: 'world_source_blocks_v1',
  chunks: 'world_search_chunks_v1',
} as const;

const id = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const articleId = Type.Integer({ minimum: 1, maximum: 2 ** 52 - 1 });
const count = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const text = Type.String({ pattern: '^[^\\u0000]*$' });
const sha256 = Type.String({ pattern: '^[a-f0-9]{64}$' });
const article = Type.Object({
  id, article_id: articleId, record_kind: Type.Union([Type.Literal('head'), Type.Literal('withdrawn')]),
  platform: text, platform_item_id: text, source_url: text, title_raw: text, description_raw: text,
  author_name: text, cover_url: text, media_kind: text, topics_json: text, published_ms: count,
  first_seen_ms: count, last_seen_ms: count, collected_ms: count, material_state: text, parts_json: text,
  input_hash: text, active_build_id: count, index_spec: text, access_mode: text, withdrawn_ms: count,
}, { additionalProperties: false });
const span = {
  id, article_id: articleId, part: text, ordinal: Type.Integer({ minimum: 0, maximum: 0xffffffff }),
  start_utf16: count, end_utf16: count,
};
const block = Type.Object({ ...span, raw_text: text, block_hash: sha256 }, { additionalProperties: false });
const chunk = Type.Object({
  ...span, build_id: id, first_block_id: id, last_block_id: id, fragment_hash: sha256,
  platform: text, published_ms: count,
}, { additionalProperties: false });
const chunkInput = Type.Object({
  ...chunk.properties, title_terms: text, topic_terms: text, heading_terms: text, body_terms: text,
}, { additionalProperties: false });

export { article as worldArticleSchema };
export type WorldArticle = Static<typeof article>;
export type WorldBlock = Static<typeof block>;
export type WorldChunk = Static<typeof chunk>;
export type WorldChunkInput = Static<typeof chunkInput>;

/** Ordered, distinct hits only. Recovery compares these IDs to its saved plan
 * to distinguish missing rows from rows with a different identity or hash. */
export interface WorldStore {
  readArticles(ids: readonly number[], signal?: AbortSignal): Promise<WorldArticle[]>;
  readBlocks(ids: readonly number[], signal?: AbortSignal): Promise<WorldBlock[]>;
  readChunks(ids: readonly number[], signal?: AbortSignal): Promise<WorldChunk[]>;
  insertBlocks(rows: readonly WorldBlock[], signal?: AbortSignal): Promise<void>;
  insertChunks(rows: readonly WorldChunkInput[], signal?: AbortSignal): Promise<void>;
  replaceArticle(row: WorldArticle, signal?: AbortSignal): Promise<void>;
  insertWithdrawal(articleId: number, withdrawnMs: number, signal?: AbortSignal): Promise<void>;
  removeBuild(articleId: number, buildId: number, signal?: AbortSignal): Promise<void>;
}

const invalid = () => new SearchIndexError('WORLD_STORE_RESPONSE_INVALID', true);
const badInput = () => new SearchIndexError('WORLD_STORE_INPUT_INVALID');
const batchSize = 64;
const batchBytes = 3 * 1024 * 1024;

function validArticle(value: unknown): value is WorldArticle {
  if (!Value.Check(article, value)) return false;
  const head = value.article_id * 2;
  if (value.record_kind === 'withdrawn') return value.id === head + 1 && value.withdrawn_ms > 0;
  return value.id === head && value.withdrawn_ms === 0 && Value.Check(sha256, value.input_hash);
}

function validBlock(value: unknown): value is WorldBlock {
  return Value.Check(block, value) && value.part !== '' && value.end_utf16 > value.start_utf16
    && value.raw_text.length === value.end_utf16 - value.start_utf16 && digest(value.raw_text) === value.block_hash;
}

function validChunk(value: WorldChunk) {
  return value.part !== '' && value.start_utf16 < value.end_utf16 && value.first_block_id <= value.last_block_id;
}

type HitResponse = {
  timed_out?: boolean; error?: unknown; warning?: unknown;
  hits?: { total?: number; total_relation?: string; hits?: Array<{ _id: number; _source: object }> };
};

export class ManticoreWorldStore implements WorldStore {
  private readonly client: ManticoreClient;
  constructor(config: NonNullable<AppConfig['manticore']>) {
    this.client = new ManticoreClient(config, 'WORLD');
  }

  private async read<T extends { id: number }>(table: string, ids: readonly number[], properties: object,
    valid: (candidate: unknown) => candidate is T, signal?: AbortSignal): Promise<T[]> {
    const requested = [...new Set(ids)];
    if (requested.some(key => !Value.Check(id, key))) throw badInput();
    const fields = Object.keys(properties).filter(field => field !== 'id');
    const found = new Map<number, T>();
    const page = async (keys: number[]): Promise<void> => {
      signal?.throwIfAborted();
      // An extra slot plus exact counts distinguish absent IDs from truncation.
      const limit = keys.length + 1;
      let result: HitResponse;
      try {
        result = await this.client.post('search', JSON.stringify({
          table, query: { in: { id: keys } }, _source: fields, limit, options: { max_matches: limit, cutoff: 0 },
        }), signal) as HitResponse;
      } catch (error) {
        if (!(error instanceof ServiceHttpError) || error.code !== 'HTTP_RESPONSE_TOO_LARGE' || keys.length < 2) throw error;
        const middle = Math.floor(keys.length / 2);
        await page(keys.slice(0, middle));
        return page(keys.slice(middle));
      }
      const hits = result?.hits?.hits;
      if (!Array.isArray(hits) || result.error || result.warning || result.timed_out !== false ||
          result.hits?.total_relation !== 'eq' || hits.length !== result.hits.total || hits.length > keys.length) throw invalid();
      for (const hit of hits) {
        if (!hit?._source || !keys.includes(hit._id) || found.has(hit._id)) throw invalid();
        const row = { ...hit._source, id: hit._id };
        if (!valid(row)) throw invalid();
        found.set(row.id, row);
      }
    };
    for (let at = 0; at < requested.length; at += batchSize) await page(requested.slice(at, at + batchSize));
    return requested.filter(key => found.has(key)).map(key => found.get(key)!);
  }

  readArticles(ids: readonly number[], signal?: AbortSignal) {
    return this.read(worldTables.articles, ids, article.properties, validArticle, signal);
  }

  readBlocks(ids: readonly number[], signal?: AbortSignal) {
    return this.read(worldTables.blocks, ids, block.properties, validBlock, signal);
  }

  readChunks(ids: readonly number[], signal?: AbortSignal) {
    return this.read(worldTables.chunks, ids, chunk.properties,
      (value): value is WorldChunk => Value.Check(chunk, value) && validChunk(value), signal);
  }

  private async insert(table: string, rows: readonly { id: number }[], signal?: AbortSignal) {
    if (new Set(rows.map(row => row.id)).size !== rows.length) throw badInput();
    let page: object[] = [], bytes = 0;
    for (const { id, ...doc } of rows) {
      signal?.throwIfAborted();
      const line = { insert: { table, id, doc } };
      const size = Buffer.byteLength(JSON.stringify(line)) + 1;
      if (size > batchBytes) throw badInput();
      if (page.length === batchSize || bytes + size > batchBytes) {
        await this.client.write(table, page, page.length, signal);
        page = [];
        bytes = 0;
      }
      bytes += size;
      page.push(line);
    }
    if (page.length) await this.client.write(table, page, page.length, signal);
  }

  async insertBlocks(rows: readonly WorldBlock[], signal?: AbortSignal) {
    if (!rows.every(validBlock)) throw badInput();
    await this.insert(worldTables.blocks, rows, signal);
  }

  async insertChunks(rows: readonly WorldChunkInput[], signal?: AbortSignal) {
    if (!rows.every(row => Value.Check(chunkInput, row) && validChunk(row))) throw badInput();
    await this.insert(worldTables.chunks, rows, signal);
  }

  async replaceArticle(row: WorldArticle, signal?: AbortSignal) {
    if (!validArticle(row) || row.record_kind !== 'head') throw badInput();
    const { id, ...doc } = row;
    const line = { replace: { table: worldTables.articles, id, doc } };
    if (Buffer.byteLength(JSON.stringify(line)) + 1 > batchBytes) throw badInput();
    await this.client.write(worldTables.articles, [line], 1, signal);
  }

  async insertWithdrawal(key: number, withdrawnMs: number, signal?: AbortSignal) {
    if (!Value.Check(articleId, key) || !Value.Check(id, withdrawnMs)) throw badInput();
    const doc = { article_id: key, record_kind: 'withdrawn', withdrawn_ms: withdrawnMs };
    await this.client.write(worldTables.articles, [{ insert: { table: worldTables.articles, id: key * 2 + 1, doc } }], 1, signal);
  }

  /** The caller holds the per-article lease. Build IDs are monotonic, so
   * an unpublished or current build must never be reclaimed as retired. */
  async removeBuild(key: number, buildId: number, signal?: AbortSignal) {
    if (!Value.Check(articleId, key) || !Value.Check(id, buildId)) throw badInput();
    const [head] = await this.readArticles([key * 2], signal);
    if (!head || head.active_build_id <= buildId) throw new SearchIndexError('WORLD_BUILD_NOT_RETIRED');
    const query = { bool: { must: [{ equals: { article_id: key } }, { equals: { build_id: buildId } }] } };
    await this.client.write(worldTables.chunks, [{ delete: { table: worldTables.chunks, query } }], 0, signal);
  }
}
