import { recorderDevicePrefix } from '../recorder-sync/source.js';
import type pg from 'pg';
import MarkdownIt from 'markdown-it';
import { DomainError } from '../identity/store.js';
import { assetKinds, type AssetKind } from '../../contracts/asset-kind.js';
import type { ContentStatus } from '../../contracts/content-status.js';
import { contentAssetSourceUrl, legacyLinkMarkdownUrl } from './source-url.js';
import { contentAssetWordCount } from './content-asset-word-count.js';

export const CONTENT_ASSET_PAGE_SIZE = 20;
export const CONTENT_ASSET_PREVIEW_LENGTH = 200;
const previewSourceLength = 2048;
// Keep only revision IDs and counts. A warm page needs just the bounded preview from PostgreSQL.
const recentWordCounts = new Map<string, ReadonlyMap<string, number>>();
const maxCachedPages = 256;
const markdown = new MarkdownIt({ html: true });
const uuid = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/iu;
interface Cursor { bindingId?: string; assetKind?: string; userId: string; updatedAt: string; contentAssetId: string }

function decodeCursor(value: string | undefined, userId: string, assetKind?: string, bindingId?:string): Cursor | undefined {
  if (value === undefined) return;
  try {
    if (!/^[A-Za-z0-9_-]{1,512}$/u.test(value)) throw new Error();
    const bytes = Buffer.from(value, 'base64url');
    if (bytes.toString('base64url') !== value) throw new Error();
    const cursor: unknown = JSON.parse(bytes.toString('utf8'));
    if (!cursor || typeof cursor !== 'object' || Array.isArray(cursor)) throw new Error();
    const c = cursor as Record<string, unknown>;
    if (Object.keys(c).length !== (3 + Number(assetKind !== undefined) + Number(bindingId !== undefined)) || c.bindingId !== bindingId || c.assetKind !== assetKind || c.userId !== userId || typeof c.contentAssetId !== 'string' || !uuid.test(c.contentAssetId)
      || typeof c.updatedAt !== 'string' || !/^[1-9]\d{3}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/u.test(c.updatedAt)) throw new Error();
    // Validate the calendar date while preserving the SQL timestamp's microseconds.
    if (new Date(c.updatedAt).toISOString() !== `${c.updatedAt.slice(0, 23)}Z`) throw new Error();
    return { userId, updatedAt: c.updatedAt, contentAssetId: c.contentAssetId };
  } catch {
    throw new DomainError(400, 'CONTENT_ASSET_CURSOR_INVALID');
  }
}

/** A bounded plain-text preview, not a generated summary or canonical contentAsset content. */
function preview(source: string): string {
  const text: string[] = [];
  const collect = (tokens: ReturnType<typeof markdown.parse>) => {
    for (const token of tokens) {
      if (token.children) collect(token.children);
      else if (['text', 'code_inline', 'code_block', 'fence'].includes(token.type)) text.push(token.content);
      if (token.block || token.type === 'softbreak' || token.type === 'hardbreak') text.push(' ');
    }
  };
  collect(markdown.parse(source, {}));
  return [...text.join('').replace(/\s+/gu, ' ').trim()].slice(0, CONTENT_ASSET_PREVIEW_LENGTH).join('');
}

interface ContentAssetListRow {
  content_asset_id: string; active_folder_id: string | null; title: string; state: string; content_asset_revision_id: string;
  etag: string; asset_kind: AssetKind; processing_status: ContentStatus; source_kind: string; source_id: string | null; created_at: Date; updated_at: Date;
  original_resource_id: string | null; cursor_updated_at: string; content_cursor: string; preview_markdown: string | null;
  tag_names: string[]; image_ids: string[]; icon_ids: string[]; duration_ms: unknown; duration_seconds: unknown;
  raw_revision: string | null; uncounted_markdown: string | null; legacy_link: string | null; has_more: boolean;
}

function audioDuration(row: ContentAssetListRow) {
  if (typeof row.duration_ms === 'number' && Number.isSafeInteger(row.duration_ms) && row.duration_ms > 0)
    return String(row.duration_ms);
  const ms = typeof row.duration_seconds === 'number' ? Math.round(row.duration_seconds * 1000) : 0;
  return Number.isSafeInteger(ms) && ms >= 0 ? String(ms) : '0';
}

function listSourceRef(asset: ContentAssetListRow) {
  // Older App-created links stored the original URL in this exact first paragraph.
  const id = asset.asset_kind === 'link'
    ? contentAssetSourceUrl(asset.source_id) ?? contentAssetSourceUrl(asset.legacy_link)
    : asset.source_id;
  return id ? { kind: asset.source_kind, id } : null;
}

/** Called after session authorization, on the same transaction connection. */
export async function listContentAssetPage(tx: pg.PoolClient, userId: string, cursor?: string, selectedKinds?: AssetKind[], binding?:{bindingId:string;deviceId:string}) {
  const kinds = selectedKinds && [...new Set(selectedKinds)].sort();
  // Single selections retain the assetKind value encoded by older cursors.
  const assetKind = kinds?.join(',');
  const after = decodeCursor(cursor, userId, assetKind,binding?.bindingId);
  // The time upper bound lets content_assets_scope start at the requested page, including
  // deep pages. The UUID breaks timestamp ties without depending on anchor existence.
  const boundary = after ? 'AND asset.updated_at <= $2::timestamptz AND (asset.updated_at < $2::timestamptz OR asset.content_asset_id > $3::uuid)' : '';
  const params: (string | string[])[] = after ? [userId, after.updatedAt, after.contentAssetId] : [userId];
  const kindFilter = kinds === undefined ? '' : `AND asset.asset_kind = ANY($${params.push(kinds)}::text[])`;
  const deviceFilter=binding ? `AND asset.source_kind='recorder_card' AND split_part(asset.source_id,'.',1)=$${params.push(recorderDevicePrefix(binding.deviceId))}` : '';
  const cacheKey = JSON.stringify([userId, assetKind, binding?.bindingId, after?.contentAssetId]);
  const previousCounts = recentWordCounts.get(cacheKey);
  const revisionParam = params.push(previousCounts ? [...previousCounts.keys()] : []);
  const legacyLinkParam = params.push(legacyLinkMarkdownUrl.source);
  const result = await tx.query<ContentAssetListRow>(`WITH candidates AS MATERIALIZED (
      SELECT asset.user_id,asset.content_asset_id,asset.folder_id,asset.title,asset.state,asset.content_asset_revision_id,asset.etag,asset.asset_kind,asset.processing_status,asset.source_kind,asset.source_id,asset.created_at,asset.updated_at,
        to_char(asset.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_updated_at
      FROM content_assets asset
      WHERE asset.user_id=$1 AND asset.state='active' ${boundary} ${kindFilter} ${deviceFilter}
      ORDER BY asset.updated_at DESC,asset.content_asset_id ASC LIMIT ${CONTENT_ASSET_PAGE_SIZE + 1}
    )
    SELECT page.*, (SELECT count(*) > ${CONTENT_ASSET_PAGE_SIZE} FROM candidates) AS has_more,
      coalesce((SELECT next_cursor::text FROM account_content_state WHERE user_id=$1), '0') AS content_cursor,
      folder.folder_id AS active_folder_id,
      left(part.content_markdown, ${previewSourceLength}) AS preview_markdown,
      part.part_revision_id AS raw_revision,
      CASE WHEN part.part_revision_id <> ALL($${revisionParam}::uuid[]) THEN part.content_markdown END AS uncounted_markdown,
      CASE WHEN page.asset_kind='link' AND part.content_markdown LIKE '[打开链接](<%'
        THEN substring(part.content_markdown FROM $${legacyLinkParam}::text)
      END AS legacy_link,
      ARRAY(SELECT t.display_name FROM content_asset_tags membership
        JOIN asset_tags t ON t.tag_id=membership.tag_id AND t.user_id=page.user_id
        WHERE membership.content_asset_id=page.content_asset_id ORDER BY t.normalized_name,t.tag_id) AS tag_names,
      ARRAY(SELECT ref.resource_id FROM content_asset_resource_refs ref
        JOIN resources r ON r.resource_id=ref.resource_id AND r.user_id=page.user_id AND r.status='ready'
        WHERE page.asset_kind='image' AND ref.content_asset_id=page.content_asset_id AND r.mime_type ILIKE 'image/%'
          AND ((ref.usage='original' AND (ref.anchor IS NULL OR ref.anchor='raw')) OR (ref.usage='inline-image' AND ref.anchor='raw'))
        GROUP BY ref.resource_id ORDER BY min(ref.ref_order)) AS image_ids,
      ARRAY(SELECT ref.resource_id FROM content_asset_resource_refs ref
        JOIN resources r ON r.resource_id=ref.resource_id AND r.user_id=page.user_id AND r.status='ready'
        WHERE page.asset_kind IN ('link','file') AND ref.content_asset_id=page.content_asset_id
          AND ref.usage='icon' AND r.mime_type ILIKE 'image/%' ORDER BY ref.ref_order) AS icon_ids,
      audio.resource_id AS original_resource_id, audio.duration_ms,
      coalesce(transcript.transcript->'durationSeconds', (
        SELECT j.transcript->'durationSeconds' FROM funasr_jobs j JOIN tasks task ON task.id=j.task_id AND task.user_id=page.user_id
        WHERE j.asset_id=page.content_asset_id AND j.resource_id=audio.resource_id AND j.asset_applied AND j.transcript IS NOT NULL
        ORDER BY task.created_at DESC,j.task_id DESC LIMIT 1
      )) AS duration_seconds
    FROM (SELECT * FROM candidates ORDER BY updated_at DESC,content_asset_id LIMIT ${CONTENT_ASSET_PAGE_SIZE}) page
    LEFT JOIN asset_folders folder ON folder.folder_id=page.folder_id AND folder.user_id=$1 AND folder.state='active'
    LEFT JOIN content_asset_parts part ON part.content_asset_id=page.content_asset_id AND part.part='raw'
    LEFT JOIN LATERAL (
      SELECT r.resource_id, r.meta->'durationMs' AS duration_ms FROM content_asset_resource_refs ref
      JOIN resources r ON r.resource_id=ref.resource_id AND r.user_id=page.user_id AND r.status='ready'
      WHERE page.asset_kind='audio' AND ref.content_asset_id=page.content_asset_id AND ref.usage='original' AND r.mime_type ILIKE 'audio/%'
      ORDER BY (ref.anchor IS NULL OR ref.anchor='raw') DESC, ref.ref_order LIMIT 1
    ) audio ON true
    LEFT JOIN content_asset_audio_transcripts transcript ON transcript.content_asset_id=page.content_asset_id AND transcript.resource_id=audio.resource_id
    ORDER BY page.updated_at DESC,page.content_asset_id ASC`, params);
  const rows = result.rows;
  const last = rows.at(-1);
  const counts = new Map<string, number>();
  for (const row of rows) {
    if (row.raw_revision) counts.set(row.raw_revision, previousCounts?.get(row.raw_revision) ?? contentAssetWordCount(row.uncounted_markdown ?? ''));
  }
  recentWordCounts.delete(cacheKey);
  if (counts.size) recentWordCounts.set(cacheKey, counts);
  if (recentWordCounts.size > maxCachedPages) recentWordCounts.delete(recentWordCounts.keys().next().value!);
  return {
    assetKinds,
    items: rows.map(asset => ({
      ...(asset.original_resource_id ? {originalResourceId:asset.original_resource_id} : {}),
      ...(asset.asset_kind === 'audio' ? { durationMs: audioDuration(asset) } : {}),
      ...(asset.asset_kind === 'image' ? { imageCount: String(asset.image_ids.length) } : {}),
      imageResourceIds: asset.image_ids, iconResourceIds: asset.icon_ids,
      tags: asset.tag_names.map(displayName => ({ displayName })),
      wordCount: String(asset.raw_revision ? counts.get(asset.raw_revision)! : 0),
      contentAssetId: asset.content_asset_id, folderId: asset.active_folder_id, title: asset.title, state: asset.state,
      contentAssetRevisionId: asset.content_asset_revision_id, etag: asset.etag, contentCursor: asset.content_cursor,
      assetKind: asset.asset_kind, contentStatus: asset.processing_status,
      sourceKind: asset.source_kind, sourceRef: listSourceRef(asset),
      createdAt: asset.created_at.toISOString(), updatedAt: asset.updated_at.toISOString(), preview: preview(asset.preview_markdown ?? ''),
    })),
    nextCursor: last?.has_more
      ? Buffer.from(JSON.stringify({ userId, assetKind, bindingId:binding?.bindingId, updatedAt: last.cursor_updated_at, contentAssetId: last.content_asset_id } satisfies Cursor)).toString('base64url')
      : null,
  };
}
