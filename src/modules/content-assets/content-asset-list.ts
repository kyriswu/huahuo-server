import { randomUUID } from 'node:crypto';
import { readRecordingProcessingBatch } from '../funasr/recording-status.js';
import { assetListMatch, assetMatchProjection, plainText, type AssetMatchHit } from './content-asset-match.js';
import { linkChannelIconUrl, readLinkCards } from './link-card.js';
import { sourceKinds } from '../../contracts/asset-source.js';
import type { JsonValue } from '../app-configs/model.js';
import { recorderDevicePrefix } from '../recorder-sync/source.js';
import { photoGallerySql } from './photo-gallery.js';
import type pg from 'pg';
import { DomainError } from '../identity/store.js';
import { assetSourceReferenceKind } from '../../contracts/asset-source-kind.js';
import { assetKinds, type AssetKind } from '../../contracts/asset-kind.js';
import type { ContentStatus } from '../../contracts/content-status.js';
import { contentAssetSourceUrl, legacyLinkMarkdownUrl } from './source-url.js';
import { contentAssetWordCount } from './content-asset-word-count.js';
import { audioDuration, pageAudioMetadataSql } from './original-audio.js';
import { digest } from '../../lib/crypto.js';
import type { AppConfig } from '../../config/config.js';
import { fileDocumentStore } from '../file-documents/repository.js';

export const CONTENT_ASSET_PAGE_SIZE = 20;
export const CONTENT_ASSET_PREVIEW_LENGTH = 200;
const previewSourceLength = 2048;
// Keep only revision IDs and counts. A warm page needs just the bounded preview from PostgreSQL.
const recentWordCounts = new Map<string, ReadonlyMap<string, number>>();
const maxCachedPages = 256;
const uuid = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/iu;
interface Cursor { bindingId?: string; assetKind?: string; nameKey?: string; userId: string; createdAt: string; contentAssetId: string }

function decodeCursor(value: string | undefined, userId: string, assetKind?: string, bindingId?:string, nameKey?:string): Cursor | undefined {
  if (value === undefined) return;
  try {
    if (!/^[A-Za-z0-9_-]{1,512}$/u.test(value)) throw new Error();
    const bytes = Buffer.from(value, 'base64url');
    if (bytes.toString('base64url') !== value) throw new Error();
    const cursor: unknown = JSON.parse(bytes.toString('utf8'));
    if (!cursor || typeof cursor !== 'object' || Array.isArray(cursor)) throw new Error();
    const c = cursor as Record<string, unknown>;
    if (Object.keys(c).length !== (3 + Number(assetKind !== undefined) + Number(bindingId !== undefined) + Number(nameKey !== undefined))
      || c.nameKey !== nameKey || c.bindingId !== bindingId || c.assetKind !== assetKind || c.userId !== userId || typeof c.contentAssetId !== 'string' || !uuid.test(c.contentAssetId)
      || typeof c.createdAt !== 'string' || !/^[1-9]\d{3}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/u.test(c.createdAt)) throw new Error();
    // Validate the calendar date while preserving the SQL timestamp's microseconds.
    if (new Date(c.createdAt).toISOString() !== `${c.createdAt.slice(0, 23)}Z`) throw new Error();
    return { userId, createdAt: c.createdAt, contentAssetId: c.contentAssetId };
  } catch {
    throw new DomainError(400, 'CONTENT_ASSET_CURSOR_INVALID');
  }
}

/** A bounded plain-text preview, not a generated summary or canonical contentAsset content. */
function preview(source: string): string {
  return [...plainText(source)].slice(0, CONTENT_ASSET_PREVIEW_LENGTH).join('');
}

interface ContentAssetListRow {
  content_asset_id: string; active_folder_id: string | null; title: string; state: string; content_asset_revision_id: string;
  etag: string; asset_kind: AssetKind; source_kind: string; source_id: string | null; created_at: Date; updated_at: Date;
  cursor_created_at: string; content_cursor: string; preview_markdown: string | null;
  tag_names: string[];
  match_hit?: AssetMatchHit;
  raw_revision: string | null; file_word_count:number|null; uncounted_markdown: string | null; legacy_link: string | null; has_more: boolean;
}

function listSourceRef(asset: ContentAssetListRow) {
  // Older App-created links stored the original URL in this exact first paragraph.
  const id = asset.asset_kind === 'link'
    ? contentAssetSourceUrl(asset.source_id) ?? contentAssetSourceUrl(asset.legacy_link)
    : asset.source_id;
  return id ? { kind: assetSourceReferenceKind(asset.source_kind,asset.asset_kind), id } : null;
}

const filterLabels: Record<AssetKind, string> = {
  image: '图片', file: '文件', audio: '音频', link: '链接', creative: '文字',
};

function filterIcons(value: JsonValue | undefined) {
  const icons = new Map<string, string>();
  if (!Array.isArray(value)) return icons;
  for (const row of value) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
    const { kind, icon_url } = row;
    if (typeof kind === 'string' && typeof icon_url === 'string' && icon_url.trim()) {
      icons.set(kind, icon_url);
    }
  }
  return icons;
}

export function assetFilterOptions(config: Record<string, JsonValue>) {
  const types = filterIcons(config.home_asset_filter);
  const sources = filterIcons(config.asset_source_filter);
  return {
    assetKinds: assetKinds.map(kind => ({ kind, label: filterLabels[kind], icon_url: types.get(kind) ?? '' })),
    sourceKinds: sourceKinds.map(option => ({ ...option, icon_url: sources.get(option.source) ?? '' })),
  };
}

/** Called after session authorization, on the same transaction connection. */
export async function listContentAssetPage(tx: pg.PoolClient, userId: string, cursor?: string, selectedKinds?: AssetKind[],
  binding?:{bindingId:string;deviceId:string}, name?:string, keyword?:string, config?:AppConfig, selectedIds?:string[], sources?:string[]) {
  const kinds = selectedKinds && [...new Set(selectedKinds)].sort();
  const ids = selectedIds && [...new Set(selectedIds)].sort();
  if (ids && (cursor !== undefined || ids.length === 0 || ids.length > CONTENT_ASSET_PAGE_SIZE)) throw new DomainError(400, 'BAD_REQUEST');
  if (sources && selectedKinds && selectedKinds.length !== sources.length) throw new DomainError(400, 'BAD_REQUEST');
  // Keep existing cursors byte-compatible. Normalize complete pairs, not each column.
  const pairs = sources?.map((source, i) => [selectedKinds?.[i], source].join(':'));
  const assetKind = pairs ? 'source:' + digest([...new Set(pairs)].sort().join(',')) : kinds?.join(',');
  const query = (keyword ?? name)?.trim().toLowerCase();
  // A title filter and a full keyword search represent different result sets.
  const nameKey = query ? (keyword === undefined ? digest(query) : 'keyword:' + digest(query)) : undefined;
  const after = decodeCursor(cursor, userId, assetKind,binding?.bindingId,nameKey);
  // Both columns have the same descending order in content_assets_graph_recent.
  // Seek directly to the boundary, including within equal creation timestamps.
  const boundary = after ? 'AND (asset.created_at,asset.content_asset_id) < ($2::timestamptz,$3::uuid)' : '';
  const params: (string | string[] | number)[] = after ? [userId, after.createdAt, after.contentAssetId] : [userId];
  const idParam = ids ? params.push(ids) : undefined;
  const kindParam = kinds === undefined ? undefined : params.push(kinds);
  const perKind = kindParam !== undefined && !ids;
  const kindFilter = perKind ? 'AND asset.asset_kind=selected.kind'
    : kindParam === undefined ? '' : `AND asset.asset_kind = ANY($${kindParam}::text[])`;
  // The existing per-kind page scan uses distinct types. Retain the original
  // positions (including repeated types) when matching the source for each row.
  const sourceFilter = !sources ? '' : selectedKinds
    ? `AND (asset.asset_kind, asset.source_kind) IN (SELECT * FROM unnest($${params.push(selectedKinds)}::text[], $${params.push(sources)}::text[]))`
    : `AND asset.source_kind=ANY($${params.push(sources)}::text[])`;
  const deviceFilter=binding ? `AND asset.source_kind='recorder_card' AND split_part(asset.source_id,'.',1)=$${params.push(recorderDevicePrefix(binding.deviceId))}` : '';
  const term = query && '$' + params.push(query);
  const marker = keyword === undefined ? undefined : randomUUID();
  const fileMatches = new Map<string, string>();
  if (query && keyword!==undefined && config?.manticore && !binding && (!kinds || kinds.includes('file'))) {
    const index=fileDocumentStore(config);
    let last:string|null=null;
    for (;;) {
      const documents: Array<{id:string}>=(await tx.query<{id:string}>(`SELECT DISTINCT d.id FROM file_documents d
        JOIN content_asset_parts p ON p.file_document_id=d.id AND p.part='raw' AND p.pending_file_document_id IS NULL
        JOIN content_assets a ON a.content_asset_id=p.content_asset_id AND a.user_id=d.user_id
        WHERE d.user_id=$1 AND a.asset_kind='file' AND a.state='active' AND a.processing_status='ready'
          AND d.summary_markdown IS NOT NULL AND ($2::uuid IS NULL OR d.id>$2) ORDER BY d.id LIMIT 128`,[userId,last])).rows;
      if (!documents.length) break;
      const ids:string[]=documents.map(document=>document.id);
      const matches=await index.searchDistinct(userId,ids,query,ids.length,undefined,marker);
      for (const match of matches) fileMatches.set(match.documentId, match.markedPassage!);
      last=ids.at(-1)!;
    }
  }
  const fileIds = fileMatches.size ? `$${params.push([...fileMatches.keys()])}::uuid[]` : undefined;
  const fileFilter = fileIds ? ` OR raw.file_document_id=ANY(${fileIds})` : '';
  const contentFilter = term && keyword !== undefined ? `
    OR EXISTS (
      SELECT 1 FROM content_asset_tags membership
      JOIN asset_tags tag ON tag.tag_id=membership.tag_id AND tag.user_id=asset.user_id
      WHERE membership.content_asset_id=asset.content_asset_id AND strpos(lower(tag.display_name),${term}) > 0)
    OR EXISTS (
      SELECT 1 FROM content_asset_read_parts raw
      WHERE raw.content_asset_id=asset.content_asset_id AND raw.part='raw'
        AND (strpos(lower(raw.content_markdown),${term}) > 0 ${fileFilter}))` : '';
  const keywordFilter = term ? `AND (
    strpos(lower(asset.title),${term}) > 0
    OR EXISTS (
      SELECT 1 FROM content_asset_resource_refs ref JOIN resources original
        ON original.user_id=asset.user_id AND original.resource_id=ref.resource_id AND original.status='ready'
      WHERE ref.content_asset_id=asset.content_asset_id AND ref.usage='original'
        AND strpos(lower(original.file_name),${term}) > 0)
    ${contentFilter}
  )` : '';
  const cacheKey = JSON.stringify([userId, assetKind, binding?.bindingId, nameKey, after?.contentAssetId, ids]);
  const previousCounts = recentWordCounts.get(cacheKey);
  const revisionParam = params.push(previousCounts ? [...previousCounts.keys()] : []);
  const legacyLinkParam = params.push(legacyLinkMarkdownUrl.source);
  // The bounded ID reads have a fixed query shape and are frequent during
  // recovery. Reuse their plans as well as the default home page.
  const statement = !sources && !after && !binding && !query
    ? ids ? (kinds ? 'content_asset_cards_by_kind' : 'content_asset_cards')
      : !kinds ? 'content_asset_home_created_page' : undefined
    : undefined;
  // With a literal 21 and a small estimated account, the generic plan can
  // sort the entire account. Binding the limit favors an early index stop.
  const pageLimit = params.push(CONTENT_ASSET_PAGE_SIZE + 1);
  const predicate = `asset.user_id=$1 AND asset.state='active' ${boundary} ${kindFilter} ${sourceFilter} ${deviceFilter} ${keywordFilter}`;
  const candidates = `SELECT asset.content_asset_id,asset.created_at
    FROM content_assets asset
    WHERE ${predicate}
    ORDER BY asset.created_at DESC,asset.content_asset_id DESC LIMIT $${pageLimit}::int`;
  // A record outside the first 21 matches of its kind cannot enter the
  // combined first 21. Seek each kind independently and merge bounded pages.
  // Materialize the bounded primary-key lookup before filtering by owner. A
  // generic plan must not turn a request for a few historical IDs into a
  // scan of the owner's time index. Ownership is checked before projection.
  const candidatePage = idParam !== undefined ? `
    WITH requested AS MATERIALIZED (
      SELECT content_asset_id,user_id,state,created_at,asset_kind,source_kind,source_id,title
      FROM content_assets WHERE content_asset_id=ANY($${idParam}::uuid[])
    )
    SELECT asset.content_asset_id,asset.created_at FROM requested asset
    WHERE ${predicate}
    ORDER BY asset.created_at DESC,asset.content_asset_id DESC LIMIT $${pageLimit}::int`
    : perKind ? `
    SELECT matching.* FROM unnest($${kindParam}::text[]) selected(kind)
    CROSS JOIN LATERAL (${candidates}) matching
    ORDER BY matching.created_at DESC,matching.content_asset_id DESC LIMIT $${pageLimit}::int`
    : candidates;
  const result = await tx.query<ContentAssetListRow>({
    name: statement,
    values: params,
    text: `WITH candidates AS MATERIALIZED (${candidatePage})
    SELECT page.content_asset_id,page.title,page.state,page.content_asset_revision_id,page.etag,
      ${term && keyword !== undefined ? assetMatchProjection(term, fileIds) + ' AS match_hit,' : ''}
      page.asset_kind,page.source_kind,page.source_id,page.created_at,page.updated_at,
      to_char(page.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_created_at,
      (SELECT count(*) > ${CONTENT_ASSET_PAGE_SIZE} FROM candidates) AS has_more,
      coalesce((SELECT next_cursor::text FROM account_content_state WHERE user_id=$1), '0') AS content_cursor,
      folder.folder_id AS active_folder_id,
      left(coalesce(doc.summary_markdown,part.content_markdown), ${previewSourceLength}) AS preview_markdown,
      part.part_revision_id AS raw_revision,doc.word_count AS file_word_count,
      CASE WHEN doc.id IS NULL AND part.part_revision_id <> ALL($${revisionParam}::uuid[]) THEN part.content_markdown END AS uncounted_markdown,
      CASE WHEN page.asset_kind='link' AND part.content_markdown LIKE '[打开链接](<%'
        THEN substring(part.content_markdown FROM $${legacyLinkParam}::text)
      END AS legacy_link,
      ARRAY(SELECT t.display_name FROM content_asset_tags membership
        JOIN asset_tags t ON t.tag_id=membership.tag_id AND t.user_id=page.user_id
        WHERE membership.content_asset_id=page.content_asset_id ORDER BY t.normalized_name,t.tag_id) AS tag_names
    FROM (SELECT * FROM candidates ORDER BY created_at DESC,content_asset_id DESC LIMIT ${CONTENT_ASSET_PAGE_SIZE}) keys
    JOIN content_assets page ON page.content_asset_id=keys.content_asset_id AND page.user_id=$1 AND page.state='active'
    LEFT JOIN asset_folders folder ON folder.folder_id=page.folder_id AND folder.user_id=$1 AND folder.state='active'
    LEFT JOIN content_asset_read_parts part ON part.content_asset_id=page.content_asset_id AND part.part='raw'
    LEFT JOIN file_documents doc ON doc.id=part.file_document_id AND doc.user_id=page.user_id
    ORDER BY page.created_at DESC,page.content_asset_id DESC`,
  });
  const rows = result.rows;
  const last = rows.at(-1);
  const counts = new Map<string, number>();
  for (const row of rows) {
    if (row.raw_revision) counts.set(row.raw_revision, row.file_word_count ?? previousCounts?.get(row.raw_revision) ?? contentAssetWordCount(row.uncounted_markdown ?? ''));
  }
  recentWordCounts.delete(cacheKey);
  if (counts.size) recentWordCounts.set(cacheKey, counts);
  if (recentWordCounts.size > maxCachedPages) recentWordCounts.delete(recentWordCounts.keys().next().value!);
  return {
    items: rows.map(asset => ({
      ...(asset.match_hit && {match: assetListMatch(asset.match_hit, query!, marker!, fileMatches)}),
      tags: asset.tag_names.map(displayName => ({ displayName })),
      wordCount: String(asset.raw_revision ? counts.get(asset.raw_revision)! : 0),
      contentAssetId: asset.content_asset_id, folderId: asset.active_folder_id, title: asset.title, state: asset.state,
      contentAssetRevisionId: asset.content_asset_revision_id, etag: asset.etag, contentCursor: asset.content_cursor,
      assetKind: asset.asset_kind,
      sourceKind: asset.source_kind, sourceRef: listSourceRef(asset),
      createdAt: asset.cursor_created_at, updatedAt: asset.updated_at.toISOString(), preview: preview(asset.preview_markdown ?? ''),
    })),
    nextCursor: !ids && last?.has_more
      ? Buffer.from(JSON.stringify({ userId, assetKind, bindingId:binding?.bindingId, nameKey, createdAt: last.cursor_created_at, contentAssetId: last.content_asset_id } satisfies Cursor)).toString('base64url')
      : null,
  };
}

export type AssetPage = Awaited<ReturnType<typeof listContentAssetPage>>;

type MediaRow = {
  content_asset_id: string; asset_kind: AssetKind; processing_status: ContentStatus;
  shared_file_status: ContentStatus | null; image_ids: string[]; icon_ids: string[];
  original_resource_id: string | null; duration_ms: unknown; duration_seconds: unknown;
};

// Status, gallery access and audio metadata can move independently of the asset cursor.
// Resolve them together for at most one page, including on a Redis hit.
async function readLiveAssetCards(tx: pg.PoolClient, userId: string, page: AssetPage) {
  const ids = page.items.map(item => item.contentAssetId);
  const rows = ids.length ? (await tx.query<MediaRow>({
    name: 'content_asset_live_cards',
    values: [userId, ids],
    text: `
    WITH requested AS MATERIALIZED (
      SELECT content_asset_id, user_id, state, asset_kind, processing_status
      FROM content_assets WHERE content_asset_id=ANY($2::uuid[])
    )
    SELECT page.content_asset_id,page.asset_kind,page.processing_status,
      CASE WHEN part.pending_file_document_id IS NOT NULL THEN
        CASE WHEN pending_task.state IS NULL OR pending_task.state IN ('failed','cancelled') THEN 'failed' ELSE 'processing' END
      END AS shared_file_status,
      CASE WHEN page.asset_kind='image' THEN ARRAY(
        SELECT g.resource_id FROM (${photoGallerySql}) g GROUP BY g.resource_id ORDER BY min(g.position)
      ) ELSE ARRAY[]::uuid[] END AS image_ids,
      ARRAY(SELECT ref.resource_id FROM content_asset_resource_refs ref
        JOIN resources r ON r.resource_id=ref.resource_id AND r.user_id=page.user_id AND r.status='ready'
        WHERE page.asset_kind IN ('link','file') AND ref.content_asset_id=page.content_asset_id
          AND ref.usage='icon' AND r.mime_type ILIKE 'image/%' ORDER BY ref.ref_order) AS icon_ids,
      audio.resource_id AS original_resource_id, audio.duration_ms, audio.duration_seconds
    FROM requested page
    LEFT JOIN content_asset_parts part ON part.content_asset_id=page.content_asset_id
      AND part.part='raw'
    LEFT JOIN file_documents pending_doc ON pending_doc.id=part.pending_file_document_id AND pending_doc.user_id=page.user_id
    LEFT JOIN tasks pending_task ON pending_task.id=pending_doc.task_id AND pending_task.user_id=page.user_id
    LEFT JOIN LATERAL (${pageAudioMetadataSql}) audio ON true
    WHERE page.user_id=$1 AND page.state='active'`,
  })).rows : [];
  const live = new Map(rows.map(row => [row.content_asset_id, row]));
  return page.items.flatMap(item => {
    const row = live.get(item.contentAssetId);
    if (!row) return [];
    return [{
      ...item, contentStatus: row.shared_file_status ?? row.processing_status,
      ...(row.original_resource_id ? {originalResourceId: row.original_resource_id} : {}),
      ...(row.asset_kind === 'audio' ? {durationMs: audioDuration(row) ?? '0'} : {}),
      ...(row.asset_kind === 'image' ? {imageCount: String(row.image_ids.length)} : {}),
      imageResourceIds: row.image_ids, iconResourceIds: row.icon_ids,
    }];
  });
}

export async function readLiveAssetPage(tx: pg.PoolClient, userId: string, page: AssetPage) {
  const items = await readLiveAssetCards(tx, userId, page);
  const audioIds = items.filter(item => item.assetKind === 'audio').map(item => item.contentAssetId);
  const linkIds = items.filter(item => item.assetKind === 'link').map(item => item.contentAssetId);
  const states = await readRecordingProcessingBatch(tx, userId, audioIds);
  const cards = await readLinkCards(tx, userId, linkIds);
  return {...page, items: items.map(item => {
    const card = cards.get(item.contentAssetId);
    const channelIconUrl = item.assetKind === 'link' ? linkChannelIconUrl(card?.linkPlatform, item.sourceRef?.id) : undefined;
    const processing = states.get(item.contentAssetId);
    return {...item, channelIconUrl, subtitle: card?.subtitle ?? null, ...(processing && {processing})};
  })};
}

export type LiveAssetPage = Awaited<ReturnType<typeof readLiveAssetPage>>;
