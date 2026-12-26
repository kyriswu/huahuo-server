import { canonical, digest } from '../../lib/crypto.js';
import { advanceCodePoints, CHUNK_RULE_VERSION, splitSourceSpans } from '../../lib/document-processing/source-spans.js';
import type { WorldArticle, WorldBlock, WorldChunkInput } from '../../integrations/search-index/world.js';
import type { WorldMaterial } from './provider.js';

export const maxArticleId = 2 ** 52 - 1;
const blockSize = 4096;
const maxLength = 2_000_000;
const maxChunks = 8192;
const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });
export const worldChunkRules = {version:CHUNK_RULE_VERSION, maxChars:2000, overlapChars:50, reserveOverlap:true} as const;
export const indexSpec = `world-${worldChunkRules.maxChars}-${worldChunkRules.overlapChars}-zh-icu-${process.versions.icu}-${worldChunkRules.version}-reserved`;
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
export function validId(id: unknown, max = Number.MAX_SAFE_INTEGER): id is number {
  return typeof id==='number' && Number.isSafeInteger(id) && id > 0 && id <= max;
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
      const end = advanceCodePoints(text, start, text.length, blockSize);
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

// A malformed persisted manifest cannot repair itself through network retries.
function arrayField(raw:string):unknown[] {
  let value:unknown;
  try { value=JSON.parse(raw); }
  catch { throw new WorldConflict('WORLD_INTEGRITY_MISMATCH'); }
  ensure(Array.isArray(value));
  return value;
}

function topics(raw:string) {
  const values=arrayField(raw);
  ensure(values.every((value):value is string=>typeof value==='string' && validText(value)));
  return values;
}

export function inputHash(head: Pick<WorldArticle,'title_raw'|'description_raw'|'topics_json'>, parts: PartInfo[]) {
  return digest(canonical([head.title_raw,head.description_raw,topics(head.topics_json),parts]));
}

export function manifest(head: WorldArticle): PartInfo[] {
  const parts = arrayField(head.parts_json);
  ensure(parts.length<=partOrder.length && parts.every((p):p is PartInfo=>{
    if (!p || typeof p!=='object') return false;
    const info=p as Partial<PartInfo>;
    return typeof info.part==='string' && (info.origin==='platform' || info.origin==='asr') &&
      typeof info.body_hash==='string' && /^[a-f0-9]{64}$/.test(info.body_hash) &&
      validId(info.length_utf16,maxLength) && validId(info.block_count,Math.ceil(info.length_utf16/blockSize)) &&
      validId(info.first_block_id) && validId(info.first_block_id+(info.block_count-1));
  }));
  let total = 0;
  for (const info of parts) total+=info.length_utf16;
  ensure(total<=maxLength && ordered(parts) && (parts.length ? head.material_state==='complete' :
    head.material_state==='metadata_only' && head.active_build_id===0) && inputHash(head,parts)===head.input_hash);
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

export function sourceIds(parts:PartInfo[]) {
  return parts.flatMap(part=>ids(part.first_block_id,part.block_count));
}

// WorldStore returns rows in requested order, omitting missing IDs. Verify
// every position against the manifest before using a single part.
export function restoreSources(articleId:number, parts:PartInfo[], rows:WorldBlock[]) {
  let offset=0;
  const sources=parts.map(part=>{
    const start=offset;
    offset+=part.block_count;
    return restore(articleId,part,rows.slice(start,offset));
  });
  ensure(offset===rows.length);
  return sources;
}

export function worldTerms(text: string) {
  const terms: string[] = [];
  for (const token of segmenter.segment(text.normalize('NFKC').toLowerCase())) {
    if (token.isWordLike) terms.push(token.segment);
  }
  return terms.join(' ');
}

export async function buildChunks(head: WorldArticle, sources: Source[], build: number, first: number, signal?:AbortSignal): Promise<WorldChunkInput[]> {
  const chunks: WorldChunkInput[] = [];
  const title = worldTerms(head.title_raw);
  const topicTerms = worldTerms(topics(head.topics_json).join(' '));
  for (const {info, text, blocks} of sources) {
    let lo = 0, hi = 0;
    const spans = await splitSourceSpans(text,0,text.length,worldChunkRules,signal);
    for (const [ordinal,{start,end,coreStart}] of spans.entries()) {
      signal?.throwIfAborted();
      ensure(end > coreStart && chunks.length < maxChunks, 'WORLD_CHUNK_LIMIT');
      const content = text.slice(start,end);
      while (blocks[lo]!.end_utf16 <= start) lo++;
      while (blocks[hi]!.end_utf16 < end) hi++;
      chunks.push({id:first + chunks.length, article_id:head.article_id, build_id:build, part:info.part,
        ordinal, start_utf16:start, end_utf16:end, first_block_id:blocks[lo]!.id,
        last_block_id:blocks[hi]!.id, fragment_hash:digest(content), platform:head.platform,
        published_ms:head.published_ms, title_terms:title, topic_terms:topicTerms, heading_terms:'', body_terms:worldTerms(content)});
    }
  }
  ensure(chunks.length);
  return chunks;
}
