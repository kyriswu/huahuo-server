import type { AppConfig } from '../../config/config.js';
import { digest } from '../../lib/crypto.js';
import { SearchIndexError } from '../../lib/search-index/types.js';
import { fileChunkId, shortFileMaxChars, type FileChunk, type FileContentPlan } from '../../modules/file-documents/content.js';
import { ServiceHttpClient, readJsonResponse } from '../http-client.js';

export const fileChunkTable = 'huahuo_file_document_chunks_v1';
export const shortFileTable = 'huahuo_file_document_short_v1';

interface DocumentIdentity { id: string; user_id: string }
export interface StoredFileChunk extends FileChunk {
  id: string;
  documentId: string;
  score: number;
}

const hex = /^[a-f0-9]{64}$/u;
const invalid = () => new SearchIndexError('FILE_DOCUMENT_STORE_RESPONSE_INVALID', true);
type JsonRow = Record<string, unknown>;
type BulkAck = { errors?: boolean; error?: unknown; skipped_lines?: number; items?: Array<{bulk?:{table:string;status:number;created:number}}> };
type SearchAck = { error?: unknown; timed_out?: boolean; hits?: { hits?: Array<{_source?:JsonRow;_score?:number}> } };
const batchSize = 64;

export class ManticoreFileDocuments {
  private readonly http = new ServiceHttpClient({ dependency: 'manticore' });
  constructor(private readonly config: NonNullable<AppConfig['manticore']>) {}

  private post(operation: 'bulk' | 'search', body: string, signal?: AbortSignal) {
    return this.http.request(this.config.url + '/' + operation, {
      method: 'POST', body, signal, headers: {
        authorization: 'Bearer ' + this.config.token,
        'content-type': operation === 'bulk' ? 'application/x-ndjson' : 'application/json',
      },
    }, { timeoutMs: 10_000, operation }, async response => {
      if (!response.ok) throw new SearchIndexError('FILE_DOCUMENT_STORE_UNAVAILABLE', response.status >= 500 || response.status === 429);
      return readJsonResponse(response, 4 * 1024 * 1024);
    });
  }

  private async write(table: string, lines: object[], created: number, signal?: AbortSignal) {
    const result = await this.post('bulk', lines.map(line => JSON.stringify(line)).join('\n') + '\n', signal) as BulkAck;
    const ack = result?.items?.[0]?.bulk;
    if (!ack || result.errors !== false || result.error || result.skipped_lines !== 0 ||
        result.items?.length !== 1 || ack.table !== table || ![200,201].includes(ack.status) || ack.created !== created) throw invalid();
  }

  private condition(document: DocumentIdentity) {
    return { bool: { must: [{ equals: { user_id: document.user_id } }, { equals: { document_id: document.id } }] } };
  }

  /** Only the owner of an unpublished document calls replace. Stable keys and a fresh
   * deletion also make a retry after a partial write safe. */
  async replace(document: DocumentIdentity, text: string, plan: FileContentPlan, signal?: AbortSignal) {
    await this.remove(document, signal);
    for (let at = 0; at < plan.chunks.length; at += batchSize) {
      signal?.throwIfAborted();
      const page = plan.chunks.slice(at, at + batchSize);
      await this.write(fileChunkTable, page.map(chunk => ({ insert: { table: fileChunkTable, doc: {
        chunk_id: fileChunkId(document.id, chunk), document_id: document.id, user_id: document.user_id,
        ordinal: chunk.ordinal, source_start: chunk.start, source_end: chunk.end,
        core_start: chunk.coreStart, core_end: chunk.coreEnd, content_hash: chunk.contentHash, body: chunk.content,
      } } })), page.length, signal);
    }
    if (plan.charCount <= shortFileMaxChars) {
      await this.write(shortFileTable, [{ insert: { table: shortFileTable, doc: {
        document_id: document.id, user_id: document.user_id, content_hash: plan.contentHash, body: text,
      } } }], 1, signal);
    }
  }

  async remove(document: DocumentIdentity, signal?: AbortSignal) {
    for (const table of [fileChunkTable, shortFileTable])
      await this.write(table, [{ delete: { table, query: this.condition(document) } }], 0, signal);
  }

  private async hits(table: string, query: object, limit: number, fields: string[], sort?: object[], signal?: AbortSignal) {
    const result = await this.post('search', JSON.stringify({ table, query, _source: fields, limit, ...(sort && { sort }) }), signal) as SearchAck;
    const hits = result?.hits?.hits;
    if (!Array.isArray(hits) || hits.length > limit || result.error || result.timed_out) throw invalid();
    return hits.map(hit => {
      if (!hit._source || typeof hit._source !== 'object') throw invalid();
      return { source: hit._source, score: hit._score ?? 0 };
    });
  }

  private async chunks(query: object, userId: string, limit: number, sort?: object[], signal?: AbortSignal) {
    const hits = await this.hits(fileChunkTable, query, limit, [
      'chunk_id','document_id','user_id','ordinal','source_start','source_end','core_start','core_end','content_hash','body',
    ], sort, signal);
    return hits.map(({source, score}): StoredFileChunk => {
      const {chunk_id:id, document_id:documentId, user_id, ordinal, source_start:start, source_end:end,
        core_start:coreStart, core_end:coreEnd, content_hash:contentHash, body:content} = source;
      if (typeof id !== 'string' || !hex.test(id) || typeof documentId !== 'string' || user_id !== userId
        || typeof ordinal !== 'number' || !Number.isSafeInteger(ordinal) || ordinal < 0
        || typeof start !== 'number' || typeof end !== 'number' || typeof coreStart !== 'number' || typeof coreEnd !== 'number'
        || ![start,end,coreStart,coreEnd].every(Number.isSafeInteger) || start < 0 || start > coreStart
        || coreStart >= coreEnd || coreEnd > end || typeof content !== 'string' || content.length !== end - start
        || typeof contentHash !== 'string' || digest(content) !== contentHash || !Number.isFinite(score)
        || fileChunkId(documentId,{ordinal,contentHash}) !== id) throw invalid();
      return { id, documentId, ordinal, start, end, coreStart, coreEnd, contentHash, content, score };
    });
  }

  async shortBody(document: DocumentIdentity, expectedHash: string, signal?: AbortSignal) {
    const results = await this.hits(shortFileTable, this.condition(document), 2,
      ['document_id','user_id','content_hash','body'], undefined, signal);
    const row = results[0]?.source;
    if (results.length !== 1 || row?.document_id !== document.id || row.user_id !== document.user_id
      || row.content_hash !== expectedHash || typeof row.body !== 'string' || digest(row.body) !== expectedHash) throw invalid();
    return row.body;
  }

  async range(document: DocumentIdentity, start: number, end: number, signal?: AbortSignal) {
    const pieces: string[] = [];
    let cursor = start, after = -1;
    while (cursor < end) {
      const result = await this.chunks({ bool: { must: [
        { equals: { user_id: document.user_id } }, { equals: { document_id: document.id } },
        { range: { core_start: { lt: end } } }, { range: { core_end: { gt: start } } },
        ...(after >= 0 ? [{ range: { ordinal: { gt: after } } }] : []),
      ] } }, document.user_id, batchSize, [{ ordinal: 'asc' }], signal);
      if (!result.length) throw invalid();
      for (const chunk of result) {
        if (chunk.documentId !== document.id || chunk.ordinal <= after || chunk.coreStart > cursor || chunk.coreEnd <= cursor) throw invalid();
        const next = Math.min(end, chunk.coreEnd);
        pieces.push(chunk.content.slice(cursor - chunk.start, next - chunk.start));
        cursor = next;
        after = chunk.ordinal;
      }
    }
    return pieces.join('');
  }

  /** Get the best matching slice per document. Excluding documents already
   * found prevents one long document from occupying the entire asset page. */
  async searchDistinct(userId:string,documentIds:readonly string[],query:string,count:number,signal?:AbortSignal) {
    const selected=new Map<string,StoredFileChunk>();
    let remaining=[...new Set(documentIds)];
    while (remaining.length && selected.size<count) {
      signal?.throwIfAborted();
      const hits=await this.search(userId,remaining,query,Math.max(batchSize,Math.min(128,count)),signal);
      if (!hits.length) break;
      for (const hit of hits) {
        if (!remaining.includes(hit.documentId)) throw invalid();
        const prior=selected.get(hit.documentId);
        if (!prior || hit.score>prior.score) selected.set(hit.documentId,hit);
      }
      remaining=remaining.filter(id=>!selected.has(id));
    }
    return [...selected.values()].sort((a,b)=>b.score-a.score||a.id.localeCompare(b.id)).slice(0,count);
  }

  async search(userId: string, documentIds: readonly string[], query: string, limit: number, signal?: AbortSignal) {
    if (!documentIds.length || !query.trim()) return [];
    const hits = await this.chunks({ bool: { must: [
      { equals: { user_id: userId } }, { in: { document_id: documentIds } }, { match_phrase: { body: query } },
    ] } }, userId, limit, undefined, signal);
    if (hits.some(hit => !documentIds.includes(hit.documentId))) throw invalid();
    return hits;
  }
}
