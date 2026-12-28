import type pg from 'pg';
import { linkExtractionKind, linkOutlineKind } from '../tasks/model.js';
import { linkPlatformForUrl } from '../../lib/link-extraction/index.js';

// Public image URLs from the platforms' home or download pages.
const channelIcons = new Map<string, string>([
  ['xiaohongshu', 'https://picasso-static.xiaohongshu.com/fe-platform/f43dc4a8baf03678996c62d8db6ebc01a82256ff.png'],
  ['wechat', 'https://res.wx.qq.com/a/wx_fed/assets/res/OTE0YTAw.png'],
  ['bilibili', 'https://i0.hdslb.com/bfs/activity-plat/static/20220518/49ddaeaba3a23f61a6d2695de40d45f0/2nqyzFm9He.jpeg@96w_96h.webp'],
  ['douyin', 'https://lf-douyin-pc-web.douyinstatic.com/obj/douyin-pc-web/2025_0313_logo.png'],
]);

export function linkChannelIconUrl(importedPlatform?: string, sourceUrl?: string) {
  const platform = importedPlatform ?? (sourceUrl && linkPlatformForUrl(sourceUrl));
  return platform ? channelIcons.get(platform === 'wechat_channels' ? 'wechat' : platform) : undefined;
}

export async function readLinkCards(tx: pg.PoolClient, userId: string, assetIds: readonly string[]) {
 const cards = new Map<string, { linkPlatform?: string; subtitle?: string }>();
 if (!assetIds.length) return cards;
 // The outline input captures the extracted title in the import transaction, before the asset can be renamed.
 const { rows } = await tx.query<{content_asset_id: string; platform: string | null; source_title: unknown}>({name:'link_cards_by_asset',text:`
  SELECT DISTINCT ON (j.content_asset_id) j.content_asset_id,j.source_platform AS platform,
    CASE WHEN i.body IS JSON OBJECT THEN i.body::json->'title' END AS source_title
  FROM content_jobs j
  JOIN content_assets a ON a.content_asset_id=j.content_asset_id AND a.user_id=$2 AND a.state='active' AND a.asset_kind='link'
  JOIN tasks t ON t.id=j.task_id AND t.user_id=a.user_id AND t.workspace_id IS NULL AND t.kind=$3
  LEFT JOIN tasks o ON o.id=j.outline_task_id AND o.user_id=t.user_id AND o.workspace_id IS NULL AND o.kind=$4
  LEFT JOIN task_inputs i ON i.id=o.input_id AND i.user_id=o.user_id AND i.workspace_id IS NULL
  WHERE j.content_asset_id=ANY($1::uuid[]) AND j.operation='import' AND t.state='succeeded'
  ORDER BY j.content_asset_id,t.created_at DESC,t.id DESC`, values:[assetIds, userId, linkExtractionKind, linkOutlineKind]});
 for (const card of rows) {
  const title = typeof card.source_title === 'string' ? card.source_title.trim() : '';
  // These adapters supply a generic title when the source has neither a title nor a description.
  const placeholder = (card.platform === 'douyin' && title === '抖音作品') ||
   (card.platform === 'xiaohongshu' && title === '小红书笔记');
  cards.set(card.content_asset_id, {
   ...(card.platform && {linkPlatform: card.platform}),
   ...(title && !placeholder && {subtitle: title}),
  });
 }
 return cards;
}
