import type pg from 'pg';
import { canonicalWorkUrl, WorldProviderError } from '../../integrations/collection/types.js';
import { digest } from '../../lib/crypto.js';
import { isPlatformShortHost, linkPlatformForUrl } from '../../lib/link-extraction/index.js';
import { platforms } from '../collection-config/plan.js';
import { readLinkCards } from '../content-assets/link-card.js';
import { contentAssetSourceUrl, legacyLinkMarkdownUrl } from '../content-assets/source-url.js';
import { maxArticleId } from '../external-world/material.js';
import { visibleHeads, type WorldReader } from '../external-world/read.js';
import { assertScope, type Scope, transaction } from '../identity/store.js';
import { currentMatches } from '../news-feed/repository.js';
import { isAllowedLink } from './probe.js';
import type { LinkReference, LinkTarget } from './types.js';

const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/iu;
const validArticleId = (id: string) => /^[1-9]\d{0,15}$/u.test(id) && Number(id)<=maxArticleId;

interface AssetSource {
  source_id: string | null;
  legacy_link: string | null;
  news_article_id: string | null;
  input_hash: string | null;
  importedTitle?: string;
}

function ownedLink(pool: pg.Pool, scope: Scope, id: string) {
  return transaction(pool,async tx => {
    await assertScope(tx,scope);
    // A saved article outlives the feed window. A missing or revoked ledger
    // record must never turn it into an ordinary user-supplied URL.
    const {rows} = await tx.query<AssetSource>(`
      SELECT a.source_id, a.news_article_id::text, article.input_hash,
        CASE WHEN a.news_article_id IS NULL AND coalesce(a.source_id,'') !~* '^https?://'
          THEN (SELECT substring(p.content_markdown FROM $3::text) FROM content_asset_parts p
                WHERE p.content_asset_id=a.content_asset_id AND p.part='raw')
        END AS legacy_link
      FROM content_assets a
      LEFT JOIN external_link_articles article ON article.article_id=a.news_article_id
      WHERE a.content_asset_id=$1 AND a.user_id=$2 AND a.state='active' AND a.asset_kind='link'`,
    [id,scope.userId,legacyLinkMarkdownUrl.source]);
    const row = rows[0];
    if (row?.news_article_id === null && row.source_id && linkPlatformForUrl(row.source_id) === 'xiaohongshu') {
      // The successful import captured this title before any user edits.
      const card = (await readLinkCards(tx,scope.userId,[id])).get(id);
      if (card?.linkPlatform === 'xiaohongshu' && card.subtitle) row.importedTitle = card.subtitle;
    }
    return row;
  });
}

function importedTarget(id: string, asset: AssetSource): LinkTarget | undefined {
  const direct = contentAssetSourceUrl(asset.source_id);
  const source = direct ?? contentAssetSourceUrl(asset.legacy_link);
  if (!source) return;
  const platform = linkPlatformForUrl(source);
  if (!platform || platform === 'huahuo' || platform === 'xiaoyuzhou') return;
  const url = new URL(source);
  url.protocol = 'https:';
  if (!isAllowedLink(platform,url.href)) return;

  // Older clients stored the URL in editable Markdown. A changed first
  // paragraph must not resolve to the previous short link's cached work.
  const target: LinkTarget = {
    platform, sourceUrl:url.href, scope:'asset:'+id+(direct ? '' : ':'+digest(url.href)),
    ...(asset.importedTitle && {title:asset.importedTitle,trustedTitle:true}),
  };
  if (platform === 'wechat') {
    if (url.pathname === '/s') {
      target.itemId = ['__biz','mid','idx'].map(key => url.searchParams.get(key)).join('_');
    }
    return target;
  }
  if (platform === 'wechat_channels') return target;
  if (platform === 'bilibili' && url.searchParams.has('p')) target.partId = url.searchParams.get('p')!;
  // Only direct paths identify a work. The share code must never become its ID.
  if (!isPlatformShortHost(platform,url.hostname)) {
    const work = url.pathname.split('/').filter(Boolean).at(-1)!;
    target.itemId = platform === 'bilibili' ? work.replace(/^av/u,'') : work;
  }
  return target;
}

async function articleTarget(reader: WorldReader | undefined, id: string, hash: string, expectedUrl?: string) {
  if (!reader || !validArticleId(id)) return;
  const head = (await visibleHeads(reader,[Number(id)],AbortSignal.timeout(4000))).get(Number(id));
  if (!head || head.material_state !== 'complete' || head.input_hash !== hash ||
      (expectedUrl !== undefined && expectedUrl !== head.source_url)) return;
  const platform = platforms.find(p => p === head.platform);
  if (!platform) return;
  const {source_url:sourceUrl, platform_item_id:itemId} = head;
  try {
    if (canonicalWorkUrl({platform,platformItemId:itemId,sourceUrl}) !== sourceUrl) return;
  } catch (error) {
    if (error instanceof WorldProviderError) return;
    throw error;
  }
  return {platform,itemId,sourceUrl,title:head.title_raw,scope:'public'};
}

export function createSourceReader(pool: pg.Pool, reader: WorldReader | undefined) {
  return async (scope: Scope, ref: LinkReference): Promise<LinkTarget | undefined> => {
    const {sourceType,sourceId,topicId} = ref;
    if (sourceType === 'article') {
      if (!validArticleId(sourceId) || (topicId !== undefined && !uuid.test(topicId))) return;
      const eligibleHash = async () => (await currentMatches(pool,scope,[sourceId],topicId)).get(sourceId)?.hash;
      const hash = await eligibleHash();
      if (!hash) return;
      const target = await articleTarget(reader,sourceId,hash);
      // Just as in NewsFeed.article, never keep locks during directory I/O,
      // then recheck the caller's eligibility against the same version.
      if (target && await eligibleHash() === hash) return target;
      return;
    }
    if (sourceType !== 'asset' || topicId !== undefined || !uuid.test(sourceId)) return;
    const id = sourceId.toLowerCase();
    const asset = await ownedLink(pool,scope,id);
    if (!asset) return;
    if (asset.news_article_id === null) return importedTarget(id,asset);
    if (!asset.source_id || !asset.input_hash) return;
    const target = await articleTarget(reader,asset.news_article_id,asset.input_hash,asset.source_id);
    if (!target) return;
    const latest = await ownedLink(pool,scope,id);
    if (latest?.news_article_id === asset.news_article_id && latest.source_id === asset.source_id &&
        latest.input_hash === asset.input_hash) return target;
  };
}
