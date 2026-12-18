import { Type, type Static, type TObject } from '@sinclair/typebox';
import type { AppConfig } from '../../config/config.js';
import { DomainError } from '../identity/store.js';
import { shortFileMaxChars } from './content.js';
import { fileDocumentStore, type ReadyFileDocument } from './repository.js';
import type { StoredFileChunk } from '../../integrations/search-index/file-documents.js';

export const FileReadProperties = {
  mode: Type.Optional(Type.Union([Type.Literal('summary'),Type.Literal('full'),Type.Literal('range'),Type.Literal('search')])),
  documentVersion: Type.Optional(Type.String({pattern:'^[a-f0-9]{64}$'})),
  startOffset: Type.Optional(Type.Integer({minimum:0,maximum:2147483647})),
  endOffset: Type.Optional(Type.Integer({minimum:0,maximum:2147483647})),
  query: Type.Optional(Type.String({minLength:1,maxLength:2000})),
  limit: Type.Optional(Type.Integer({minimum:1,maximum:50})),
};
export type FileReadRequest = Static<TObject<typeof FileReadProperties>>;

interface FileReaderSource {
  documentId?: string;
  contentHash: string;
  summary: string;
  totalChars: number;
  sourceLength: number;
  chunkCount: number;
  shortBody(): Promise<string>;
  range(start: number,end: number): Promise<string>;
  search(query: string,limit: number): Promise<Array<Pick<StoredFileChunk,'id'|'start'|'end'|'content'|'score'>>>;
}

function invalidRange(): never {
  throw new DomainError(400,'FILE_DOCUMENT_RANGE_INVALID');
}

function checkRequest(request: FileReadRequest, source: FileReaderSource) {
  if (request.documentVersion !== undefined && request.documentVersion !== source.contentHash)
    throw new DomainError(409,'FILE_DOCUMENT_VERSION_CHANGED');
  const mode = request.mode ?? 'summary';
  if (mode === 'range') {
    if (request.startOffset === undefined || request.endOffset === undefined ||
      !Number.isSafeInteger(request.startOffset) || !Number.isSafeInteger(request.endOffset) ||
      request.startOffset < 0 || request.startOffset >= request.endOffset || request.endOffset > source.sourceLength) invalidRange();
  } else if (mode === 'full') {
    if (request.endOffset !== undefined || (request.startOffset !== undefined && (!Number.isSafeInteger(request.startOffset)
      || request.startOffset < 0 || request.startOffset >= source.sourceLength))) invalidRange();
  } else if (request.startOffset !== undefined || request.endOffset !== undefined) invalidRange();
  if (mode === 'search') {
    if (!request.query?.trim() || request.query.length > 2000 ||
      (request.limit !== undefined && (!Number.isInteger(request.limit) || request.limit<1 || request.limit>50)))
      throw new DomainError(400,'FILE_DOCUMENT_QUERY_INVALID');
  } else if (request.query !== undefined || request.limit !== undefined) throw new DomainError(400,'FILE_DOCUMENT_QUERY_INVALID');
  return mode;
}

async function readIntent(source: FileReaderSource, request: FileReadRequest) {
  const mode = checkRequest(request,source);
  const base = {
    mode, documentId:source.documentId, documentVersion:source.contentHash, offsetUnit:'utf16' as const,
    totalChars:source.totalChars, sourceLength:source.sourceLength, chunkCount:source.chunkCount,
  };
  if (mode === 'summary') return {...base,text:source.summary,truncated:true};
  if (mode === 'search') {
    const matches = (await source.search(request.query!.trim(),request.limit??10)).map(hit=>({
      chunkId:hit.id,startOffset:hit.start,endOffset:hit.end,text:hit.content,score:hit.score,
    }));
    return {...base,matches,text:matches.map(hit=>'['+hit.startOffset+', '+hit.endOffset+')\n'+hit.text).join('\n\n'),truncated:true};
  }
  if (mode === 'full' && !request.startOffset && source.totalChars <= shortFileMaxChars) {
    return {...base,text:await source.shortBody(),startOffset:0,endOffset:source.sourceLength,nextOffset:null,truncated:false};
  }

  const start = request.startOffset ?? 0, requestedEnd = mode==='range' ? request.endOffset! : source.sourceLength;
  let end = Math.min(requestedEnd,start+shortFileMaxChars);
  const probeStart = start>0 ? start-1 : start, probeEnd = Math.min(source.sourceLength,end+1);
  const probe = await source.range(probeStart,probeEnd);
  // Readers and callers use UTF-16 positions. A page boundary may never split a surrogate.
  const localStart = start-probeStart;
  if (localStart && /[\uD800-\uDBFF]/u.test(probe[localStart-1]!) && /[\uDC00-\uDFFF]/u.test(probe[localStart]!)) invalidRange();
  const localEnd = end-probeStart;
  if (end < source.sourceLength && /[\uD800-\uDBFF]/u.test(probe[localEnd-1]!) && /[\uDC00-\uDFFF]/u.test(probe[localEnd]!)) {
    if (end === requestedEnd) invalidRange();
    end--;
  }
  return {...base,text:probe.slice(localStart,end-probeStart),startOffset:start,endOffset:end,
    nextOffset:end<requestedEnd?end:null,truncated:start>0||end<source.sourceLength};
}

export async function readFileIntent(config: AppConfig | undefined, document: ReadyFileDocument, request: FileReadRequest = {}) {
  return readIntent({
    documentId:document.id,contentHash:document.content_sha256,summary:document.summary_markdown,
    totalChars:document.char_count,sourceLength:document.source_length,chunkCount:document.chunk_count,
    shortBody:()=>fileDocumentStore(config).shortBody(document,document.content_sha256),
    range:(start,end)=>fileDocumentStore(config).range(document,start,end),
    search:(query,limit)=>fileDocumentStore(config).search(document.user_id,[document.id],query,limit),
  },request);
}
