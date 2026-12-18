import { digest } from '../../lib/crypto.js';
import { analyzeDocumentStructure } from '../../lib/document-processing/structure.js';
import { type SectionRange } from '../../lib/document-processing/types.js';
import { contentAssetWordCount } from '../content-assets/content-asset-word-count.js';
import { DomainError } from '../identity/store.js';

export const fileChunkMaxChars = 2_000;
export const shortFileMaxChars = 20_000;
const overlapChars = 50;
const summaryExcerptChars = 180;

export interface FileChunk {
  ordinal: number;
  start: number;
  end: number;
  coreStart: number;
  coreEnd: number;
  content: string;
  contentHash: string;
}

export interface FileContentPlan {
  chunks: FileChunk[];
  summary: string;
  charCount: number;
  sourceLength: number;
  wordCount: number;
  contentHash: string;
}

function advance(text: string, start: number, end: number, count: number) {
  let at = start;
  while (at < end && count-- > 0) at += text.codePointAt(at)! > 0xffff ? 2 : 1;
  return at;
}

function rewind(text: string, start: number, lower: number, count: number) {
  let at = start;
  while (at > lower && count-- > 0) {
    at--;
    if (at > lower && /[\uDC00-\uDFFF]/u.test(text[at]!)) at--;
  }
  return at;
}

/** All cuts use source positions. Even whitespace-only spans survive reconstruction. */
function naturalCut(text: string, cursor: number, limit: number, end: number): number {
  if (limit >= end) return end;
  const window = text.slice(cursor, limit);
  const paragraph = [...window.matchAll(/\r?\n[ \t]*\r?\n+/gu)].at(-1);
  if (paragraph) return cursor + paragraph.index + paragraph[0].length;
  const sentence = [...window.matchAll(/[。！？；]|[.!?;](?=\s|$)|\r?\n/gu)].at(-1);
  return sentence ? cursor + sentence.index + sentence[0].length : limit;
}

function chunkRange(text: string, range: SectionRange, chunks: FileChunk[]) {
  let cursor = range.sourceStart;
  while (cursor < range.sourceEnd) {
    const start = cursor === range.sourceStart ? cursor : rewind(text, cursor, range.sourceStart, overlapChars);
    const limit = advance(text, start, range.sourceEnd, fileChunkMaxChars);
    const end = naturalCut(text, cursor, limit, range.sourceEnd);
    const content = text.slice(start, end);
    chunks.push({ ordinal: chunks.length, start, end, coreStart: cursor, coreEnd: end,
      content, contentHash: digest(content) });
    cursor = end;
  }
}

function shorten(text: string, max: number) {
  const end = advance(text, 0, text.length, max);
  return text.slice(0, end) + (end < text.length ? '…' : '');
}

/** Extract evidence from the entire range, including its middle and end. */
function excerpt(text: string, max = summaryExcerptChars) {
  const plain = text.replace(/^ {0,3}#{1,6}\s+.*$/gmu, '').replace(/\s+/gu, ' ').trim();
  const sentences = plain.match(/[^。！？.!?；;]+[。！？.!?；;]*/gu)?.map(s => s.trim()).filter(Boolean) ?? [];
  if (sentences.length < 3) {
    if (Array.from(plain).length <= max) return plain;
    const first = shorten(plain, Math.floor(max / 2));
    const tail = plain.slice(rewind(plain, plain.length, 0, Math.floor(max / 2)));
    return first + tail;
  }
  const selected = [sentences[0]!, sentences[Math.floor(sentences.length / 2)]!, sentences.at(-1)!];
  return [...new Set(selected)].map(value => shorten(value, Math.floor(max / selected.length))).join(' ');
}

interface OverviewEntry { start: number; end: number; title: string; excerpt: string }

function overviewEntries(text: string, ranges: SectionRange[], chunks: FileChunk[]): OverviewEntry[] {
  const entries: OverviewEntry[] = [];
  if (!ranges.some(range => range.headingPath.length)) {
    // Plain-text documents get consecutive coverage groups of up to three retrieval slices.
    for (let at = 0; at < chunks.length; at += 3) {
      const first = chunks[at]!, last = chunks[Math.min(at + 2, chunks.length - 1)]!;
      entries.push({ start: first.coreStart, end: last.coreEnd, title: '正文 ' + (entries.length + 1),
        excerpt: excerpt(text.slice(first.coreStart, last.coreEnd)) });
    }
  } else {
    for (const range of ranges) {
      // Keep each author-supplied heading with its actual non-overlapping span.
      const title = range.headingPath.join(' / ') || '开头';
      entries.push({ start: range.sourceStart, end: range.sourceEnd, title: shorten(title, 160),
        excerpt: excerpt(text.slice(range.sourceStart, range.sourceEnd)) });
    }
  }
  return entries;
}

export async function planFileContent(text: string): Promise<FileContentPlan> {
  if (!text.trim() || text.includes('\0')) throw new DomainError(422, 'DOCUMENT_EXTRACTION_EMPTY_TEXT');
  const structure = await analyzeDocumentStructure(text);
  const chunks: FileChunk[] = [];
  for (const range of structure.ranges) chunkRange(text, range, chunks);
  if (!chunks.length || chunks[0]!.coreStart !== 0 || chunks.at(-1)!.coreEnd !== text.length)
    throw new Error('FILE_DOCUMENT_PLAN_INCOMPLETE');
  const entries = overviewEntries(text, structure.ranges, chunks);
  const leaders = [...new Set([0, Math.floor(entries.length / 2), entries.length - 1])]
    .map(index => entries[index]).filter((entry):entry is OverviewEntry=>Boolean(entry));
  const summary = [
    '原文位置为 UTF-16，范围左闭右开。',
    '',
    '## 整体概览',
    ...leaders.map(entry => '– ' + (entry.excerpt || entry.title)),
    '',
    '## 章节与原文范围',
    ...entries.map(entry => '### ' + entry.title + ' [' + entry.start + ', ' + entry.end + ')\n' + entry.excerpt),
  ].join('\n\n');
  return { chunks, summary, sourceLength: text.length, charCount: Array.from(text).length,
    wordCount: contentAssetWordCount(text), contentHash: digest(text) };
}

export function fileChunkId(documentId: string, chunk: Pick<FileChunk, 'ordinal' | 'contentHash'>) {
  return digest(JSON.stringify([documentId, chunk.ordinal, chunk.contentHash]));
}
