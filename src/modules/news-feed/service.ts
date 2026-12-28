import type pg from 'pg';
import type { WorldArticle } from '../../integrations/search-index/world.js';
import { seal, unseal } from '../../lib/crypto.js';
import { platforms } from '../collection-config/plan.js';
import { maxArticleId } from '../external-world/material.js';
import { readWorldArticle, visibleHeads, type WorldReader } from '../external-world/read.js';
import { DomainError, type Scope } from '../identity/store.js';
import { candidates, currentMatches, type Match, type Position } from './repository.js';

function pagePosition(cursor: string, key: string) {
  try {
    if (!/^[\w-]+\.[\w-]+\.[\w-]+$/.test(cursor)) throw Error();
    return unseal<Position>(cursor,key);
  } catch {
    throw new DomainError(400,'NEWS_CURSOR_INVALID');
  }
}

async function readIndex<T>(reader: WorldReader | undefined, read: (store: WorldReader) => Promise<T>) {
  if (!reader) throw new DomainError(503,'NEWS_FEED_UNAVAILABLE');
  try { return await read(reader); }
  catch { throw new DomainError(503,'NEWS_FEED_UNAVAILABLE'); }
}

function card(head: WorldArticle, match: Match) {
  if (head.material_state !== 'complete' || head.input_hash !== match.hash ||
      !platforms.some(platform => platform === head.platform)) return;
  const date = new Date(head.published_ms);
  return {
    articleId:match.id, title:head.title_raw, description:Array.from(head.description_raw.slice(0,600)).slice(0,300).join(''),
    platform:head.platform, author:head.author_name, coverUrl:head.cover_url || null, sourceUrl:head.source_url,
    publishedAt:head.published_ms > 0 && Number.isFinite(date.getTime()) ? date.toISOString() : null,
    matchedTags:match.tags,
    assetSave: {
      status:match.asset_state === null ? 'not_saved' : match.asset_state === 'active' ? 'saved' : 'deleted',
      contentAssetId:match.asset_id,
    },
  };
}

export class NewsFeed {
  constructor(private readonly pool: pg.Pool, private readonly reader: WorldReader | undefined,
    private readonly secret: string) {}

  // Every enabled domain is readable without following it. Recheck eligibility
  // in the asset transaction after the remote directory read.
  async sourceForSave(articleId:string) {
    const id = Number(articleId);
    const heads = await readIndex(this.reader, store => visibleHeads(store,[id],AbortSignal.timeout(4000)));
    const head = heads.get(id);
    if (!head || head.material_state !== 'complete' || !platforms.some(p => p === head.platform))
      throw new DomainError(404,'NEWS_ARTICLE_NOT_FOUND');
    return {url:head.source_url,hash:head.input_hash};
  }

  async list(scope: Scope, limit: number, cursor?: string, topicId?:string) {
    const prefix = topicId===undefined ? 'news-feed:' : 'news-domain:'+topicId+':';
    const key = prefix + scope.userId + ':' + this.secret;
    const before = cursor === undefined ? undefined : pagePosition(cursor,key);
    // One head plus one withdrawal marker per article, up to 64 directory keys per call.
    const batch = 32;
    const budget = Math.max(batch,limit*3);
    const {rows,hasFollows} = await candidates(this.pool,scope,budget+1,before,topicId);
    const signal = AbortSignal.timeout(4000);
    const items: NonNullable<ReturnType<typeof card>>[] = [];
    let last: Position | undefined;
    const page = (next?: Position) => ({
      items,hasFollows,hasMore:!!next,nextCursor:next ? seal(next,key) : null,
    });
    for (let start=0; start<Math.min(rows.length,budget); start+=batch) {
      const slice = rows.slice(start,Math.min(start+batch,budget));
      const heads = await readIndex(this.reader, store => visibleHeads(store,slice.map(row=>Number(row.id)),signal));
      if (!heads.size) continue;
      const matches = await currentMatches(this.pool,scope,[...heads.keys()].map(String),topicId);
      for (const row of slice) {
        const head = heads.get(Number(row.id));
        const match = matches.get(row.id);
        const item = head && match && card(head,match);
        if (!item) continue;
        if (items.length === limit) return page(last);
        items.push(item);
        last = row;
      }
    }
    // Advance over filtered candidates even if the entire scan was withdrawn.
    return page(rows.length > budget ? rows[budget-1] : undefined);
  }

  async article(scope: Scope, articleId: string, topicId?:string) {
    const missing = () => new DomainError(404,'NEWS_ARTICLE_NOT_FOUND');
    if (Number(articleId)>maxArticleId) throw new DomainError(400,'NEWS_ARTICLE_INVALID');
    const candidate = (await currentMatches(this.pool,scope,[articleId],topicId)).get(articleId);
    if (!candidate) throw missing();
    const article = await readIndex(this.reader, store =>
      readWorldArticle(store,Number(articleId),AbortSignal.timeout(5000),platforms,candidate.hash));
    if (!article) throw missing();
    const match = (await currentMatches(this.pool,scope,[articleId],topicId)).get(articleId);
    const item = match && card(article.head,match);
    if (!item) throw missing();
    return {...item, parts:article.parts};
  }
}
