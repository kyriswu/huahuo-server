import type { WorldArticle, WorldBlock, WorldChunk, WorldStore } from '../../integrations/search-index/world.js';
import { digest } from '../../lib/crypto.js';
import { textChunkMaxChars } from '../../lib/document-processing/chunker.js';
import { advance } from '../../lib/document-processing/cuts.js';
import { ensure, ids, manifest, maxArticleId, restoreSources, sourceIds, validId, type PartInfo, type Source } from './material.js';

export type WorldReader = Pick<WorldStore,'readArticles'|'readBlocks'|'readChunks'>;

async function directories(store:WorldReader, articleIds:readonly number[], signal?:AbortSignal) {
  const requested = new Set(articleIds);
  const keys: number[] = [];
  for (const id of requested) {
    ensure(validId(id,maxArticleId));
    keys.push(2*id,2*id+1);
  }
  const rows = new Map<number,WorldArticle>();
  if (!keys.length) return rows;
  for (const row of await store.readArticles(keys,signal)) {
    ensure(requested.has(row.article_id) && !rows.has(row.id) &&
      row.id===2*row.article_id+(row.record_kind==='withdrawn'?1:0));
    rows.set(row.id,row);
  }
  return rows;
}

export async function directory(store:WorldReader, articleId:number, signal?:AbortSignal) {
  const rows = await directories(store,[articleId],signal);
  return {head:rows.get(2*articleId),withdrawn:rows.has(2*articleId+1)};
}

async function loadParts(store:WorldReader, parts:PartInfo[], signal?:AbortSignal) {
  return parts.length ? store.readBlocks(sourceIds(parts),signal) : [];
}

export async function readSources(store:WorldReader, head:WorldArticle, signal?:AbortSignal):Promise<Source[]> {
  const parts=manifest(head);
  return restoreSources(head.article_id,parts,await loadParts(store,parts,signal));
}

export async function visibleHeads(store:WorldReader, ids:readonly number[], signal?:AbortSignal) {
  const rows = await directories(store,ids,signal);
  const heads = new Map<number,WorldArticle>();
  for (const row of rows.values()) {
    if (row.record_kind==='head' && row.access_mode==='public' && !rows.has(row.id+1)) heads.set(row.article_id,row);
  }
  return heads;
}

// Only the first manifest was verified. Compare its inputs as well as the stored hash and source identity.
function sameSource(before:WorldArticle, after?:WorldArticle):after is WorldArticle {
  return !!after && before.article_id===after.article_id && before.platform===after.platform &&
    before.platform_item_id===after.platform_item_id && before.source_url===after.source_url &&
    before.published_ms===after.published_ms && before.material_state===after.material_state &&
    before.title_raw===after.title_raw && before.description_raw===after.description_raw &&
    before.topics_json===after.topics_json && before.parts_json===after.parts_json &&
    before.input_hash===after.input_hash;
}

export function sameBuild(before:WorldArticle, after?:WorldArticle) {
  return sameSource(before,after) && after.active_build_id===before.active_build_id && after.index_spec===before.index_spec;
}

export function matchesChunkMetadata(head:WorldArticle, hit:WorldChunk) {
  return hit.platform===head.platform && hit.published_ms===head.published_ms;
}

async function readVisibleMaterial(store:WorldReader, articleId:number, signal?:AbortSignal,
  allowed?:readonly string[], quote?:Pick<WorldCitation,'part'|'end'>, expectedInputHash?:string) {
  const head = (await visibleHeads(store,[articleId],signal)).get(articleId);
  if (!head || (allowed && !allowed.includes(head.platform))) return;
  if (expectedInputHash !== undefined &&
      (head.material_state !== 'complete' || head.input_hash !== expectedInputHash)) return;
  const parts = manifest(head);
  // Keep whole-part verification even for a short quote. No other part is required.
  const selected = quote ? parts.filter(p=>p.part===quote.part && quote.end<=p.length_utf16) : parts;
  ensure(!quote || selected.length,'WORLD_CITATION_MISMATCH');
  const loaded = await loadParts(store,selected,signal);
  const current = (await visibleHeads(store,[articleId],signal)).get(articleId);
  if (!sameSource(head,current)) return;
  const partsText=restoreSources(articleId,selected,loaded);
  return {head,parts:partsText.map(({info,text})=>({part:info.part,origin:info.origin,text}))};
}

export function readWorldArticle(store:WorldReader, articleId:number, signal?:AbortSignal, allowed?:readonly string[],
  expectedInputHash?:string) {
  return readVisibleMaterial(store,articleId,signal,allowed,undefined,expectedInputHash);
}

export interface WorldCitation {
  articleId: string;
  part: string;
  start: number;
  end: number;
  hash: string;
}

function checkedText(text:string, hash:string, code?:string) {
  // A hash alone cannot distinguish a lone surrogate from the UTF-8 replacement character.
  ensure(Buffer.from(text).toString()===text && digest(text)===hash,code);
  return text;
}

// A citation survives index rotation. Its coordinates refer only to the immutable source material.
export async function readWorldCitation(store:WorldReader, citation:WorldCitation, signal?:AbortSignal, allowed?:readonly string[]) {
  const {articleId,part,start,end,hash} = citation;
  ensure(typeof articleId==='string' && /^[1-9]\d{0,15}$/.test(articleId) && validId(Number(articleId),maxArticleId));
  ensure(Number.isSafeInteger(start) && start>=0 && Number.isSafeInteger(end) && end>start &&
    typeof hash==='string' && /^[a-f0-9]{64}$/.test(hash));
  const article = await readVisibleMaterial(store,Number(articleId),signal,allowed,{part,end});
  if (!article) return;
  const text = checkedText(article.parts[0]!.text.slice(start,end),hash,'WORLD_CITATION_MISMATCH');
  return {text,articleId,part,start,end,hash};
}

export function locateFragment(head:WorldArticle, hit:WorldChunk) {
  ensure(head.article_id===hit.article_id && hit.build_id && head.active_build_id===hit.build_id);
  const part = manifest(head).find(p => p.part===hit.part);
  ensure(part && hit.first_block_id>=part.first_block_id && hit.last_block_id<part.first_block_id+part.block_count &&
    hit.last_block_id-hit.first_block_id<=1 && hit.end_utf16<=part.length_utf16 && hit.start_utf16>=0 &&
    hit.end_utf16>hit.start_utf16);
  return {hit,part,range:ids(hit.first_block_id,hit.last_block_id-hit.first_block_id+1)};
}

export function restoreFragment({hit,part,range}:ReturnType<typeof locateFragment>, blocks:WorldBlock[]) {
  ensure(blocks.length===range.length && blocks.every((b,i) => b.id===range[i] && b.article_id===hit.article_id &&
    b.part===hit.part && b.ordinal===b.id-part.first_block_id && b.block_hash===digest(b.raw_text) &&
    b.start_utf16>=0 && b.end_utf16<=part.length_utf16 && b.raw_text.length>0 &&
    (b.ordinal!==0 || b.start_utf16===0) && (b.ordinal!==part.block_count-1 || b.end_utf16===part.length_utf16) &&
    b.end_utf16-b.start_utf16===b.raw_text.length && (!i || blocks[i-1]!.end_utf16===b.start_utf16)));
  const base = blocks[0]!.start_utf16;
  ensure(hit.start_utf16>=base && hit.end_utf16<=blocks.at(-1)!.end_utf16);
  const text = checkedText(blocks.map(b=>b.raw_text).join('').slice(hit.start_utf16-base,hit.end_utf16-base),hit.fragment_hash);
  ensure(advance(text,0,text.length,textChunkMaxChars)===text.length);
  return {text, articleId:String(hit.article_id), part:hit.part, start:hit.start_utf16,end:hit.end_utf16,hash:hit.fragment_hash};
}

export async function readWorldFragment(store:WorldReader, chunkId:number, signal?:AbortSignal) {
  ensure(validId(chunkId));
  const [hit] = await store.readChunks([chunkId],signal);
  if (!hit || hit.id!==chunkId || !hit.build_id) return;
  const head = (await visibleHeads(store,[hit.article_id],signal)).get(hit.article_id);
  if (head?.active_build_id !== hit.build_id || head.material_state!=='complete' || !matchesChunkMetadata(head,hit)) return;
  const location = locateFragment(head,hit);
  const blocks = await store.readBlocks(location.range,signal);
  const current = (await visibleHeads(store,[hit.article_id],signal)).get(hit.article_id);
  if (sameBuild(head,current)) return restoreFragment(location,blocks);
}
