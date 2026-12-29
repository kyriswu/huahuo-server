import type { AppConfig } from '../../config/config.js';
import { digest } from '../../lib/crypto.js';
import { SearchIndexError } from '../../lib/search-index/types.js';
import { fileChunkId, type FileChunk, type FileContentPlan } from '../../modules/file-documents/content.js';
import { ManticoreClient } from './manticore.js';

export const fileChunkTable = 'huahuo_file_document_chunks_v1';

interface DocumentIdentity { id: string; user_id: string }
export interface StoredFileChunk extends FileChunk {
  id: string;
  documentId: string;
  score: number;
  markedPassage?: string;
}

const hex = /^[a-f0-9]{64}$/u;
const invalid = () => new SearchIndexError('FILE_DOCUMENT_STORE_RESPONSE_INVALID', true);
type JsonRow = Record<string, unknown>;
type SearchAck = { error?: unknown; timed_out?: boolean; hits?: { hits?: Array<{_source?:JsonRow;_score?:number;highlight?:{body?:string[]}}> } };
const batchSize = 64;

export class ManticoreFileDocuments {
  private readonly client: ManticoreClient;
  constructor(config: NonNullable<AppConfig['manticore']>) { this.client = new ManticoreClient(config, 'FILE_DOCUMENT'); }

  private condition(document: DocumentIdentity) {
    return { bool: { must: [{ equals: { user_id: document.user_id } }, { equals: { document_id: document.id } }] } };
  }

  /** Only the owner of an unpublished document calls replace. Stable keys and a fresh
   * deletion also make a retry after a partial write safe. */
  async replace(document: DocumentIdentity, plan: FileContentPlan, signal?: AbortSignal) {
    await this.remove(document, signal);
    for (let at = 0; at < plan.chunks.length; at += batchSize) {
      signal?.throwIfAborted();
      const page = plan.chunks.slice(at, at + batchSize);
      await this.client.write(fileChunkTable, page.map(chunk => ({ insert: { table: fileChunkTable, doc: {
        chunk_id: fileChunkId(document.id, chunk), document_id: document.id, user_id: document.user_id,
        ordinal: chunk.ordinal, source_start: chunk.start, source_end: chunk.end,
        core_start: chunk.coreStart, core_end: chunk.coreEnd, content_hash: chunk.contentHash, body: chunk.content,
      } } })), page.length, signal);
    }
  }

  async remove(document: DocumentIdentity, signal?: AbortSignal) {
    await this.client.write(fileChunkTable, [{ delete: { table: fileChunkTable, query: this.condition(document) } }], 0, signal);
  }

  private async chunks(query: object, userId: string, limit: number, sort?: object[], signal?: AbortSignal, marker?: string) {
    const fields = [
      'chunk_id','document_id','user_id','ordinal','source_start','source_end','core_start','core_end','content_hash','body',
    ];
    // Only the asset list needs the engine's actual token matches. Keep range and RAG reads unchanged.
    const highlight = marker ? {fields:['body'], before_match:marker, after_match:marker, limit:240, limit_passages:1} : undefined;
    const result = await this.client.post('search', JSON.stringify({ table: fileChunkTable, query, _source: fields, limit, sort, highlight }), signal) as SearchAck;
    const hits = result?.hits?.hits;
    if (!Array.isArray(hits) || hits.length > limit || result.error || result.timed_out) throw invalid();
    return hits.map((hit): StoredFileChunk => {
      if (!hit._source || typeof hit._source !== 'object') throw invalid();
      const source = hit._source, score = hit._score ?? 0;
      const markedPassage = hit.highlight?.body?.[0];
      if (marker && (typeof markedPassage !== 'string' || !markedPassage.includes(marker))) throw invalid();
      const {chunk_id:id, document_id:documentId, user_id, ordinal, source_start:start, source_end:end,
        core_start:coreStart, core_end:coreEnd, content_hash:contentHash, body:content} = source;
      if (typeof id !== 'string' || !hex.test(id) || typeof documentId !== 'string' || user_id !== userId
        || typeof ordinal !== 'number' || !Number.isSafeInteger(ordinal) || ordinal < 0
        || typeof start !== 'number' || typeof end !== 'number' || typeof coreStart !== 'number' || typeof coreEnd !== 'number'
        || ![start,end,coreStart,coreEnd].every(Number.isSafeInteger) || start < 0 || start > coreStart
        || coreStart >= coreEnd || coreEnd > end || typeof content !== 'string' || content.length !== end - start
        || typeof contentHash !== 'string' || digest(content) !== contentHash || !Number.isFinite(score)
        || fileChunkId(documentId,{ordinal,contentHash}) !== id) throw invalid();
      return { id, documentId, ordinal, start, end, coreStart, coreEnd, contentHash, content, score,
        ...(marker && {markedPassage}) };
    });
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
  async searchDistinct(userId:string,documentIds:readonly string[],query:string,count:number,signal?:AbortSignal,marker?:string) {
    const selected=new Map<string,StoredFileChunk>();
    let remaining=[...new Set(documentIds)];
    while (remaining.length && selected.size<count) {
      signal?.throwIfAborted();
      const hits=await this.search(userId,remaining,query,Math.max(batchSize,Math.min(128,count)),signal,marker);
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

  async search(userId: string, documentIds: readonly string[], query: string, limit: number, signal?: AbortSignal, marker?:string) {
    if (!documentIds.length || !query.trim()) return [];
    const hits = await this.chunks({ bool: { must: [
      { equals: { user_id: userId } }, { in: { document_id: documentIds } }, { match: { body: { query, operator: 'and' } } },
    ] } }, userId, limit, undefined, signal, marker);
    if (hits.some(hit => !documentIds.includes(hit.documentId))) throw invalid();
    return hits;
  }
}
