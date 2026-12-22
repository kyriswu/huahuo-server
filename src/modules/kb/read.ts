import type pg from 'pg';
import { documentImportSql } from '../content-assets/file-formats.js';
import type { AssetKind } from '../../contracts/asset-kind.js';
import { assertScope, transaction, type Scope, type TransactionBudget } from '../identity/store.js';
import { tablesForSource, type KbBuild, type KbSnapshot } from './types.js';

export { readSourceBody } from './repository.js';

export interface KbBuildFilters {
  documentKey?: string;
  filters?: {
    folderIds?: string[];
    tagIds?: string[];
    sourceKinds?: string[];
    assetKinds?: AssetKind[];
    from?: string;
    to?: string;
    timeField?: 'created_at' | 'updated_at';
  };
}

export interface KbPublishedBuild extends Pick<KbBuild,
  'id' | 'source_type' | 'source_id' | 'source_revision' | 'workspace_id' |
  'content_hash' | 'chunk_count' | 'content_asset_revision_id'> {
  source_body?: string | null;
  source_bytes?: number | null;
  source_uri?: string | null;
  chunk?: KbPublishedChunk;
  plain_index_text?: boolean;
  asset_stale_source?: boolean;
  asset_title?: string;
  asset_kind?: AssetKind;
  asset_updated_at?: Date;
  asset_cursor?: string;
}

export interface KbPublishedChunk {
  point_id: string;
  ordinal: number;
  source_start: number;
  source_end: number;
  content_hash: string;
}

type BuildLookup = {
  sourceType: 'content_asset' | 'file';
  input: KbBuildFilters;
  snapshot: Pick<KbSnapshot, 'target' | 'indexLayout' | 'rules'>;
} & (
  | { pointIds: readonly string[]; ids?: never; bodyByteLimit?: never; assetView?: true }
  | { ids: readonly string[]; pointIds?: never; bodyByteLimit: number; assetView?: never }
);

export const documentSourceTypes = ['file', 'text'] as const;
export const documentJoins = `JOIN workspaces w ON w.id=b.workspace_id AND w.user_id=b.user_id AND w.state='ready'
  LEFT JOIN rag_ingestion_versions v ON b.source_type='file' AND v.id=b.source_id AND v.user_id=b.user_id AND v.workspace_id=b.workspace_id AND v.active AND v.deleted_at IS NULL
  LEFT JOIN text_ingestion_jobs j ON b.source_type='text' AND j.id=b.source_id AND j.created_by=b.user_id AND j.workspace_id=b.workspace_id`;
export const visibleDocument = "((v.content_hash=b.source_revision AND v.status='SUCCEEDED') OR (j.content_hash=b.source_revision AND j.ingest_status='success'))";
const maxAssetRecallIds = 256;
const activeAssetJoin = `JOIN content_assets asset ON asset.content_asset_id=b.source_id AND asset.user_id=b.user_id
  AND asset.state='active' AND NOT asset.default_asset_unedited AND NOT (asset.initial_outline_pending AND ${documentImportSql('asset')})`;
const rawPartTable = "content_asset_parts p ON p.content_asset_id=asset.content_asset_id AND p.part='raw'";
const rawRevisionJoin = ` JOIN ${rawPartTable} AND p.part_revision_id::text=b.source_revision`;
export const assetJoins = `${activeAssetJoin} AND asset.processing_status='ready'${rawRevisionJoin}`;

function assetFilterSql(filters: KbBuildFilters['filters'], values: unknown[]) {
  const { folderIds, sourceKinds, tagIds, assetKinds, from, to, timeField } = filters ?? {};
  const timestamp = timeField === 'created_at' ? 'asset.created_at' : 'asset.updated_at';
  let sql = '';
  if (folderIds?.length) sql += ` AND asset.folder_id=ANY($${values.push(folderIds)}::uuid[])
    AND EXISTS(SELECT 1 FROM asset_folders f WHERE f.folder_id=asset.folder_id AND f.user_id=asset.user_id AND f.state='active')`;
  if (sourceKinds?.length) sql += ` AND asset.source_kind=ANY($${values.push(sourceKinds)}::text[])`;
  if (tagIds?.length) sql += ` AND EXISTS(SELECT 1 FROM content_asset_tags membership
    JOIN asset_tags tag ON tag.tag_id=membership.tag_id AND tag.user_id=asset.user_id
    WHERE membership.content_asset_id=asset.content_asset_id AND membership.tag_id=ANY($${values.push(tagIds)}::uuid[]))`;
  if (assetKinds?.length) sql += ` AND asset.asset_kind=ANY($${values.push(assetKinds)}::text[])`;
  if (from) sql += ` AND date_trunc('milliseconds',${timestamp}) >= $${values.push(new Date(from).toISOString())}::timestamptz`;
  if (to) sql += ` AND date_trunc('milliseconds',${timestamp}) <= $${values.push(new Date(to).toISOString())}::timestamptz`;
  return sql;
}

/** Title lookup is account-owned and observes the same asset visibility and
 * selection filters as body recall. The input is a literal substring. */
export async function listAssetTitleMatches(pool:pg.Pool,scope:Scope,input:KbBuildFilters & {query:string;topK?:number},
  budget:TransactionBudget){
  return transaction(pool,async tx=>{
    await assertScope(tx,scope);
    const values:unknown[]=[scope.userId,input.query.trim(),Math.min(30,Math.max(1,input.topK??10))];
    const filter=assetFilterSql(input.filters,values);
    return (await tx.query<{id:string;revisionId:string;title:string;updatedAt:Date;cursor:string}>(
      `SELECT asset.content_asset_id AS id,asset.content_asset_revision_id::text AS "revisionId",asset.title,
        asset.updated_at AS "updatedAt",coalesce((SELECT next_cursor FROM account_content_state WHERE user_id=$1),0)::text AS cursor
       FROM content_assets asset WHERE asset.user_id=$1 AND asset.state='active' AND asset.processing_status='ready'
        AND NOT asset.default_asset_unedited AND NOT (asset.initial_outline_pending AND ${documentImportSql('asset')})
        AND strpos(lower(asset.title),lower($2))>0 ${filter}
       ORDER BY (lower(asset.title)=lower($2)) DESC,(strpos(lower(asset.title),lower($2))=1) DESC,
        asset.updated_at DESC,asset.content_asset_id LIMIT $3`,values)).rows;
  },budget);
}

const sharedFileAssetFrom=`FROM content_assets asset
  JOIN content_asset_parts p ON p.content_asset_id=asset.content_asset_id AND p.part='raw'
  JOIN file_documents d ON d.id=p.file_document_id AND d.user_id=asset.user_id
    AND d.content_sha256=p.content_sha256 AND d.summary_markdown IS NOT NULL`;
const sharedFileAssetWhere=`asset.user_id=$1 AND asset.asset_kind='file' AND asset.state='active' AND NOT asset.default_asset_unedited
  AND asset.processing_status='ready' AND p.pending_file_document_id IS NULL
  AND ($2::text IS NULL OR asset.content_asset_id::text=$2)`;
const fileRecallPageSize=128;

export interface FileAssetSearchRow {
  document_id:string; source_id:string; source_revision:string; content_asset_revision_id:string;
  content_hash:string; chunk_count:number; source_length:number; asset_title:string;asset_updated_at:Date;asset_cursor:string;
}

/** A bounded page of PG-authorized document IDs. Chat-only documents never enter asset recall. */
export function listFileAssetDocumentPage(pool:pg.Pool,scope:Scope,input:KbBuildFilters,after:string|null,budget:TransactionBudget) {
  return transaction(pool,async tx=>{
    await assertScope(tx,scope);
    const values:unknown[]=[scope.userId,input.documentKey??null,after,fileRecallPageSize];
    const filter=assetFilterSql(input.filters,values);
    const rows=(await tx.query<{id:string}>(`SELECT DISTINCT d.id ${sharedFileAssetFrom}
      WHERE ${sharedFileAssetWhere} AND ($3::uuid IS NULL OR d.id>$3) ${filter} ORDER BY d.id LIMIT $4`,values)).rows;
    return rows.map(row=>row.id);
  },budget);
}

/** Revalidate association, owner, version and visibility after the search RPC. */
export function hydrateFileAssetDocuments(pool:pg.Pool,scope:Scope,input:KbBuildFilters,documentIds:readonly string[],budget:TransactionBudget) {
  if (!documentIds.length) return Promise.resolve([] as FileAssetSearchRow[]);
  return transaction(pool,async tx=>{
    await assertScope(tx,scope);
    const values:unknown[]=[scope.userId,input.documentKey??null,documentIds];
    const filter=assetFilterSql(input.filters,values);
    return (await tx.query<FileAssetSearchRow>(`SELECT d.id AS document_id, asset.content_asset_id AS source_id,
      p.part_revision_id::text AS source_revision,asset.content_asset_revision_id,
      d.content_sha256 AS content_hash,d.chunk_count,d.source_length,asset.title AS asset_title,
      asset.updated_at AS asset_updated_at,coalesce((SELECT next_cursor FROM account_content_state WHERE user_id=$1),0)::text AS asset_cursor
      ${sharedFileAssetFrom} WHERE ${sharedFileAssetWhere} AND d.id=ANY($3::uuid[]) ${filter}
      ORDER BY asset.content_asset_id`,values)).rows;
  },budget);
}

/** undefined means the index must use the authorized account scope. An empty array proves no asset matches. */
export async function listAssetRecallSources(pool: pg.Pool, scope: Scope, input: KbBuildFilters,
  expressionBytes: number, budget: TransactionBudget): Promise<Array<{id:string; kind:AssetKind}> | undefined> {
  const filters = input.filters;
  const needsPrefilter = input.documentKey || filters?.folderIds?.length || filters?.tagIds?.length || filters?.sourceKinds?.length
    || (filters?.timeField !== 'created_at' && (filters?.from || filters?.to));
  const { statement_timeout, connectionTimeoutMillis } = pool.options ?? {};
  // A standalone scope check releases its row lock at the end of the statement.
  if (!needsPrefilter && statement_timeout && connectionTimeoutMillis
    && statement_timeout + connectionTimeoutMillis <= budget.remainingMs()) {
    budget.signal.throwIfAborted();
    await assertScope(pool, scope);
    budget.signal.throwIfAborted();
    return undefined;
  }
  return transaction(pool, async tx => {
    await assertScope(tx, scope);
    if (!needsPrefilter) return undefined;
    const values: unknown[] = [scope.userId, input.documentKey ?? null, maxAssetRecallIds + 1];
    const filter = assetFilterSql(filters, values);
    budget.signal.throwIfAborted();
    const { rows } = await tx.query<{ id: string; kind:AssetKind }>(`SELECT asset.content_asset_id AS id,asset.asset_kind AS kind FROM content_assets asset
      WHERE asset.user_id=$1 AND asset.state='active' AND NOT asset.default_asset_unedited AND NOT (asset.initial_outline_pending AND ${documentImportSql('asset')})
      AND ($2::text IS NULL OR asset.content_asset_id::text=$2)
      ${filter} LIMIT $3`, values);
    if (rows.length > maxAssetRecallIds) return undefined;
    const ids = rows.map(row => row.id);
    if (ids.length && Buffer.byteLength(`source_id in ${JSON.stringify(ids)}`) > expressionBytes) return undefined;
    return rows.sort((a,b) => a.id.localeCompare(b.id));
  }, budget);
}

export async function contentAssetSearchCursor(pool: pg.Pool, scope: Scope, budget: TransactionBudget): Promise<string> {
  return transaction(pool, async tx => {
    await assertScope(tx, scope);
    budget.signal.throwIfAborted();
    const cursor = await tx.query<{ next_cursor: string }>('SELECT next_cursor FROM account_content_state WHERE user_id=$1', [scope.userId]);
    return String(cursor.rows[0]?.next_cursor ?? 0);
  }, budget);
}

export async function listDocumentWorkspaceIds(pool: pg.Pool, scope: Scope, budget?: TransactionBudget, candidates?: readonly string[]): Promise<string[]> {
  return transaction(pool, async tx => {
    await assertScope(tx, scope);
    const { rows } = await tx.query<{ id: string }>(`SELECT id FROM workspaces WHERE user_id=$1 AND state='ready'
      AND ($2::uuid[] IS NULL OR id=ANY($2::uuid[])) ORDER BY id`, [scope.userId, candidates ?? null]);
    return rows.map(row => row.id);
  }, budget);
}

/** Preserve empty search results for installations without a document index. */
export async function hasPublishedDocuments(pool: pg.Pool, scope: Scope, documentKey?: string, budget?: TransactionBudget): Promise<boolean> {
  return transaction(pool, async tx => {
    await assertScope(tx, scope);
    const { builds } = tablesForSource('file');
    const result = await tx.query(`
      SELECT 1 FROM ${builds} b ${documentJoins}
      WHERE b.user_id=$1 AND b.source_type=ANY($2::text[]) AND ($3::text IS NULL OR b.source_id::text=$3)
        AND b.published AND ${visibleDocument}
      LIMIT 1`, [scope.userId, documentSourceTypes, documentKey ?? null]);
    return result.rows.length > 0;
  }, budget);
}

export async function listPublishedBuilds(
  pool: pg.Pool, scope: Scope,
  { sourceType, input, snapshot: { target, indexLayout, rules }, ids, pointIds, bodyByteLimit, assetView }: BuildLookup,
  budget?: TransactionBudget,
): Promise<KbPublishedBuild[]> {
  const keys = pointIds ?? ids;
  if (!keys?.length) return [];
  const { builds, chunks } = tablesForSource(sourceType);
  const isAsset = sourceType === 'content_asset';
  return transaction(pool, async tx => {
    await assertScope(tx, scope);
    const values: unknown[] = [
      scope.userId, isAsset ? ['content_asset'] : documentSourceTypes, input.documentKey ?? null, keys,
    ];
    // Build IDs in a body lookup were selected earlier in this request. Source visibility and
    // the body's revision still apply, while publication and search filters may have moved.
    if (pointIds) values.push(target.collection, target.database, target.connectionId, indexLayout ?? null, rules.version);
    const limit = `$${values.push(keys.length)}`;
    // Candidate IDs only need a visible source. Read a matching body revision when offsets must be used.
    let sourceJoin = isAsset ? activeAssetJoin : documentJoins;
    if (isAsset && assetView) sourceJoin += ` LEFT JOIN ${rawPartTable}`;
    else if (isAsset && ids) sourceJoin += rawRevisionJoin;
    const documentCondition = pointIds ? '(v.id IS NOT NULL OR j.id IS NOT NULL)' : '(v.content_hash=b.source_revision OR j.content_hash=b.source_revision)';
    if (isAsset && pointIds) sourceJoin += assetFilterSql(input.filters, values);
    if (pointIds) {
      sourceJoin += ` JOIN ${chunks} c ON c.build_id=b.id AND c.index_status='ready' AND c.point_id=ANY($4::text[])`;
    }
    const chunkProjection = pointIds ? `,jsonb_build_object(
      'point_id',c.point_id,'ordinal',c.ordinal,'source_start',c.source_start,
      'source_end',c.source_end,'content_hash',c.content_hash) AS chunk` : '';
    const sourceProjection = isAsset ? 'asset.content_asset_revision_id::text AS content_asset_revision_id' : 'b.workspace_id';
    // Manual edits maintain image references in the same transaction. A hit can reuse the indexed
    // excerpt without reading the article just to discover whether it contains an image.
    const plainTextProjection = !isAsset && pointIds && !indexLayout
      ? `,(j.source_type='MANUAL_INPUT' AND NOT EXISTS (
          SELECT 1 FROM resource_refs r WHERE r.user_id=j.created_by AND r.ref_kind='text-image'
          AND r.ref_id_external=j.id::text AND r.workspace_id=j.workspace_id)) AS plain_index_text` : '';
    // Report freshness from the same row as the title and cursor without filtering an older hit.
    const titleProjection = isAsset ? ',asset.title AS asset_title,asset.asset_kind' : '';
    const displayProjection = isAsset && assetView ? `,asset.updated_at AS asset_updated_at,
      p.part_revision_id::text IS DISTINCT FROM b.source_revision AS asset_stale_source,
      coalesce((SELECT next_cursor FROM account_content_state WHERE user_id=$1),0)::text AS asset_cursor` : '';
    let bodyProjection = '';
    if (bodyByteLimit !== undefined) {
      const body = isAsset ? 'p.content_markdown' : 'j.raw_content';
      const bytes = `octet_length(${body})`, cap = `$${values.push(bodyByteLimit)}::integer`;
      // Only transmit the ranked prefix that fits. Individually oversized bodies do not consume the prefix budget.
      bodyProjection = `,${bytes} AS source_bytes,CASE WHEN ${bytes} <= ${cap}
        AND sum(CASE WHEN ${bytes} <= ${cap} THEN ${bytes} ELSE 0 END)
          OVER (ORDER BY array_position($4::uuid[],b.id)) <= ${cap} THEN ${body} END AS source_body
        ${isAsset ? '' : ',v.canonical_content_uri AS source_uri'}`;
    }
    budget?.signal.throwIfAborted();
    return (await tx.query<KbPublishedBuild>(`
      SELECT b.id,b.source_type,b.source_id,b.source_revision,b.content_hash,b.chunk_count,
        ${sourceProjection}${plainTextProjection}${titleProjection}${displayProjection}${bodyProjection}${chunkProjection}
      FROM ${builds} b ${sourceJoin}
      WHERE b.user_id=$1 AND b.source_type=ANY($2::text[]) AND ($3::text IS NULL OR b.source_id::text=$3)
        ${pointIds ? '' : 'AND b.id=ANY($4::uuid[])'}
        ${isAsset ? '' : `AND ${documentCondition}`}
        ${pointIds ? `AND b.published
        AND b.snapshot #>> '{target,collection}'=$5
        AND b.snapshot #>> '{target,database}'=$6
        AND b.snapshot #>> '{target,connectionId}'=$7
        AND (b.snapshot->>'indexLayout') IS NOT DISTINCT FROM $8::text
        AND b.snapshot #>> '{rules,version}'=$9` : ''}
      LIMIT ${limit}`, values)).rows;
  }, budget);
}
