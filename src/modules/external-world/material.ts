import { canonical, digest } from '../../lib/crypto.js';
import { advance, naturalCut, rewind } from '../../lib/document-processing/cuts.js';
import type { WorldArticle, WorldBlock, WorldChunkInput } from '../../integrations/search-index/world.js';
import type { WorldMaterial } from './provider.js';

export const maxArticleId = 2 ** 52 - 1;
const blockSize = 4096;
const maxLength = 2_000_000;
const maxChunks = 8192;
const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });
export const indexSpec = 'world-2000-50-zh-icu-' + process.versions.icu + '-v1';
const partOrder = ['body', 'subtitle', 'transcript'];
type Part = WorldMaterial['parts'][number];
export interface PartInfo extends Pick<Part,'part'|'origin'> {
  first_block_id: number;
  block_count: number;
  length_utf16: number;
  body_hash: string;
}
export interface Source {
  info: PartInfo;
  blocks: WorldBlock[];
  text: string;
}

export class WorldConflict extends Error {}
export function ensure(ok: unknown, code = 'WORLD_INTEGRITY_MISMATCH'): asserts ok {
  if (!ok) throw new WorldConflict(code);
}
export function validId(id: number, max = Number.MAX_SAFE_INTEGER) {
  return Number.isSafeInteger(id) && id > 0 && id <= max;
}
export function ids(first: number, count: number) {
  ensure(validId(first) && validId(count, maxChunks) && validId(first + count - 1));
  return Array.from({length: count}, (_, i) => first + i);
}
function validText(text: string) {
  return typeof text === 'string' && !text.includes('\0') && Buffer.from(text).toString() === text;
}
function ordered(parts: readonly {part: string}[]) {
  return parts.length <= partOrder.length && parts.every(({part}, i) =>
    partOrder.indexOf(part) > (i ? partOrder.indexOf(parts[i - 1]!.part) : -1));
}

export function splitMaterial(articleId: number, material: WorldMaterial, first = 1): Source[] {
  ensure(validId(articleId, maxArticleId) && material.accessMode === 'public' &&
    Number.isSafeInteger(material.publishedMs) && material.publishedMs >= 0 &&
    [material.title,material.description,material.coverUrl,material.author,material.mediaKind,...material.topics].every(validText) &&
    Buffer.byteLength(JSON.stringify({...material,parts:[]})) <= 128 * 1024, 'WORLD_METADATA_INVALID');
  const parts = [...material.parts].sort((a,b) => partOrder.indexOf(a.part) - partOrder.indexOf(b.part));
  ensure(ordered(parts) && (parts.length || material.title.trim() || material.description.trim()) &&
    parts.reduce((n,p) => n + p.text.length, 0) <= maxLength, 'WORLD_MATERIAL_INVALID');
  return parts.map(({part,origin,text}) => {
    ensure(validText(text) && text.trim() && (origin === 'platform' || origin === 'asr'), 'WORLD_TEXT_INVALID');
    const blocks: WorldBlock[] = [];
    for (let start = 0; start < text.length;) {
      const end = advance(text, start, text.length, blockSize);
      const raw = text.slice(start, end);
      blocks.push({ id:first++, article_id:articleId, part, ordinal:blocks.length, start_utf16:start,
        end_utf16:end, raw_text:raw, block_hash:digest(raw) });
      start = end;
    }
    const info = {part, origin, first_block_id:blocks[0]!.id, block_count:blocks.length,
      length_utf16:text.length, body_hash:digest(text)};
    return {info, blocks, text};
  });
}

export function inputHash(head: Pick<WorldArticle,'title_raw'|'description_raw'|'topics_json'>, parts: PartInfo[]) {
  const topics: unknown = JSON.parse(head.topics_json);
  ensure(Array.isArray(topics) && topics.every(validText));
  return digest(canonical([head.title_raw, head.description_raw, topics, parts]));
}

export function manifest(head: WorldArticle): PartInfo[] {
  const parts = JSON.parse(head.parts_json) as PartInfo[];
  ensure(Array.isArray(parts) && ordered(parts) && (parts.length ? head.material_state === 'complete' :
    head.material_state === 'metadata_only' && head.active_build_id === 0) && inputHash(head, parts) === head.input_hash);
  let total = 0;
  for (const info of parts) {
    ensure(validId(info.length_utf16, maxLength) && validId(info.block_count, Math.ceil(info.length_utf16 / blockSize))
      && (info.origin === 'platform' || info.origin === 'asr') && /^[a-f0-9]{64}$/.test(info.body_hash));
    total += info.length_utf16;
  }
  ensure(total <= maxLength);
  return parts;
}

export function restore(articleId: number, info: PartInfo, blocks: WorldBlock[]): Source {
  ensure(blocks.length === info.block_count);
  let start = 0;
  for (const [ordinal, b] of blocks.entries()) {
    ensure(b.id === info.first_block_id + ordinal && b.article_id === articleId && b.part === info.part &&
      b.ordinal === ordinal && b.start_utf16 === start && b.end_utf16 === start + b.raw_text.length &&
      b.raw_text.length && validText(b.raw_text) && b.block_hash === digest(b.raw_text));
    start = b.end_utf16;
  }
  const text = blocks.map(b => b.raw_text).join('');
  ensure(start === info.length_utf16 && digest(text) === info.body_hash);
  return {info, blocks, text};
}

export function worldTerms(text: string) {
  const terms: string[] = [];
  for (const token of segmenter.segment(text.normalize('NFKC').toLowerCase())) {
    if (token.isWordLike) terms.push(token.segment);
  }
  return terms.join(' ');
}

export function buildChunks(head: WorldArticle, sources: Source[], build: number, first: number): WorldChunkInput[] {
  const chunks: WorldChunkInput[] = [];
  const title = worldTerms(head.title_raw);
  const topics = worldTerms((JSON.parse(head.topics_json) as string[]).join(' '));
  for (const {info, text, blocks} of sources) {
    let cursor = 0, lo = 0, hi = 0, ordinal = 0;
    while (cursor < text.length) {
      const start = rewind(text,cursor,0,50);
      const limit = advance(text,start,text.length,2000);
      const end = naturalCut(text,cursor,limit,text.length);
      ensure(end > cursor && chunks.length < maxChunks, 'WORLD_CHUNK_LIMIT');
      while (blocks[lo]!.end_utf16 <= start) lo++;
      while (blocks[hi]!.end_utf16 < end) hi++;
      const raw = text.slice(start,end);
      chunks.push({id:first + chunks.length, article_id:head.article_id, build_id:build, part:info.part,
        ordinal:ordinal++, start_utf16:start, end_utf16:end, first_block_id:blocks[lo]!.id,
        last_block_id:blocks[hi]!.id, fragment_hash:digest(raw), platform:head.platform,
        published_ms:head.published_ms, title_terms:title, topic_terms:topics, heading_terms:'', body_terms:worldTerms(raw)});
      cursor = end;
    }
  }
  ensure(chunks.length);
  return chunks;
}
