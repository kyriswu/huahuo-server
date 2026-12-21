import type { WorldArticle, WorldStore } from '../../integrations/search-index/world.js';
import { digest } from '../../lib/crypto.js';
import { ensure, ids, manifest, maxArticleId, restore, validId, type Source } from './material.js';

export async function directory(store:WorldStore, articleId:number, signal?:AbortSignal) {
  ensure(validId(articleId,maxArticleId));
  const rows = await store.readArticles([2*articleId,2*articleId+1],signal);
  ensure(rows.every(r=>r.article_id===articleId && r.id===2*articleId+(r.record_kind==='withdrawn'?1:0)));
  const head = rows.find(r=>r.record_kind==='head');
  const withdrawn = rows.some(r=>r.record_kind==='withdrawn');
  return {head,withdrawn};
}

export async function readSources(store:WorldStore, head:WorldArticle, signal?:AbortSignal):Promise<Source[]> {
  const sources:Source[] = [];
  for (const part of manifest(head)) {
    const blocks = await store.readBlocks(ids(part.first_block_id,part.block_count),signal);
    sources.push(restore(head.article_id,part,blocks));
  }
  return sources;
}

async function visible(store:WorldStore, id:number) {
  const {head,withdrawn} = await directory(store,id);
  if (!head || withdrawn || head.access_mode !== 'public') return;
  return head;
}

// Internal only. Recheck the marker after I/O so a withdrawal during a read fails closed.
export async function readWorldArticle(store:WorldStore, articleId:number) {
  const head = await visible(store, articleId);
  if (!head) return;
  const sources = await readSources(store,head);
  if ((await visible(store,articleId))?.input_hash !== head.input_hash) return;
  return {head, parts:sources.map(({info,text})=>({part:info.part,origin:info.origin,text}))};
}

export interface WorldCitation {
  articleId: string;
  part: string;
  start: number;
  end: number;
  hash: string;
}

function checkedText(text:string, hash:string) {
  // A hash alone cannot distinguish a lone surrogate from the UTF-8 replacement character.
  ensure(Buffer.from(text).toString()===text && digest(text)===hash);
  return text;
}

// A citation survives index rotation. Its coordinates refer only to the immutable source material.
export async function readWorldCitation(store:WorldStore, citation:WorldCitation) {
  const {articleId,part,start,end,hash} = citation;
  ensure(typeof articleId==='string' && /^[1-9]\d{0,15}$/.test(articleId) && validId(Number(articleId),maxArticleId));
  ensure(Number.isSafeInteger(start) && start>=0 && Number.isSafeInteger(end) && end>start &&
    typeof hash==='string' && /^[a-f0-9]{64}$/.test(hash));
  const article = await readWorldArticle(store,Number(articleId));
  if (!article) return;
  const source = article.parts.find(p=>p.part===part);
  ensure(source && end<=source.text.length);
  const text = checkedText(source.text.slice(start,end),hash);
  return {text,articleId,part,start,end,hash};
}

export async function readWorldFragment(store:WorldStore, chunkId:number) {
  ensure(validId(chunkId));
  const [hit] = await store.readChunks([chunkId]);
  if (!hit || hit.id!==chunkId || !hit.build_id) return;
  const head = await visible(store,hit.article_id);
  if (head?.active_build_id !== hit.build_id) return;
  const part = manifest(head).find(p => p.part===hit.part);
  ensure(part && hit.first_block_id>=part.first_block_id && hit.last_block_id<part.first_block_id+part.block_count &&
    hit.last_block_id-hit.first_block_id<=1 && hit.end_utf16<=part.length_utf16 && hit.start_utf16>=0 &&
    hit.end_utf16>hit.start_utf16);
  const range = ids(hit.first_block_id,hit.last_block_id-hit.first_block_id+1);
  const blocks = await store.readBlocks(range);
  ensure(blocks.length===range.length && blocks.every((b,i) => b.id===range[i] && b.article_id===hit.article_id &&
    b.part===hit.part && b.ordinal===b.id-part.first_block_id && b.block_hash===digest(b.raw_text) &&
    b.end_utf16-b.start_utf16===b.raw_text.length && (!i || blocks[i-1]!.end_utf16===b.start_utf16)));
  const base = blocks[0]!.start_utf16;
  ensure(hit.start_utf16>=base && hit.end_utf16<=blocks.at(-1)!.end_utf16);
  const text = checkedText(blocks.map(b=>b.raw_text).join('').slice(hit.start_utf16-base,hit.end_utf16-base),hit.fragment_hash);
  const current = await visible(store,hit.article_id);
  if (current?.active_build_id!==hit.build_id || current.input_hash!==head.input_hash) return;
  return {text, articleId:String(hit.article_id), part:hit.part, start:hit.start_utf16,end:hit.end_utf16,hash:hit.fragment_hash};
}
