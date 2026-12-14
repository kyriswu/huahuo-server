import type pg from 'pg';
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
  snapshot: Pick<KbSnapshot, 'target' | 'indexLayout'>;
} & (
  | { pointIds: readonly string[]; ids?: never; bodyByteLimit?: never }
  | { ids: readonly string[]; pointIds?: never; bodyByteLimit?: number }
);

export const documentSourceTypes = ['file', 'text'] as const;
const documentJoins = `JOIN workspaces w ON w.id=b.workspace_id AND w.user_id=b.user_id AND w.state='ready'
  LEFT JOIN rag_ingestion_versions v ON b.source_type='file' AND v.id=b.source_id AND v.user_id=b.user_id AND v.workspace_id=b.workspace_id AND v.content_hash=b.source_revision AND v.active AND v.deleted_at IS NULL AND v.status='SUCCEEDED'
  LEFT JOIN text_ingestion_jobs j ON b.source_type='text' AND j.id=b.source_id AND j.created_by=b.user_id AND j.workspace_id=b.workspace_id AND j.content_hash=b.source_revision AND j.ingest_status='success'`;
const visibleDocument = '(v.id IS NOT NULL OR j.id IS NOT NULL)';

export async function listDocumentWorkspaceIds(pool: pg.Pool, scope: Scope, budget?: TransactionBudget): Promise<string[]> {
  return transaction(pool, async tx => {
    await assertScope(tx, scope);
    const { rows } = await tx.query<{ id: string }>("SELECT id FROM workspaces WHERE user_id=$1 AND state='ready' ORDER BY id", [scope.userId]);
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
        AND b.published AND b.status='ready' AND ${visibleDocument}
      LIMIT 1`, [scope.userId, documentSourceTypes, documentKey ?? null]);
    return result.rows.length > 0;
  }, budget);
}

export async function listPublishedBuilds(
  pool: pg.Pool, scope: Scope,
  { sourceType, input, snapshot: { target, indexLayout }, ids, pointIds, bodyByteLimit }: BuildLookup,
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
      target.collection, target.database, target.connectionId, indexLayout ?? null, keys.length,
    ];
    let sourceJoin = isAsset
      ? `JOIN content_assets asset ON asset.content_asset_id=b.source_id AND asset.user_id=b.user_id AND asset.state='active' AND asset.processing_status='ready'
         JOIN content_asset_parts p ON p.content_asset_id=asset.content_asset_id AND p.part='raw' AND p.part_revision_id::text=b.source_revision`
      : documentJoins;
    if (isAsset) {
      const { folderIds, sourceKinds, tagIds, assetKinds, from, to, timeField } = input.filters ?? {};
      const timestampColumn = timeField === 'created_at' ? 'asset.created_at' : 'asset.updated_at';
      if (folderIds?.length) sourceJoin += ` AND asset.folder_id=ANY($${values.push(folderIds)}::uuid[])
        AND EXISTS(SELECT 1 FROM asset_folders f WHERE f.folder_id=asset.folder_id AND f.user_id=asset.user_id AND f.state='active')`;
      if (sourceKinds?.length) sourceJoin += ` AND asset.source_kind=ANY($${values.push(sourceKinds)}::text[])`;
      if (tagIds?.length) sourceJoin += ` AND EXISTS(SELECT 1 FROM content_asset_tags membership JOIN asset_tags at ON at.tag_id=membership.tag_id AND at.user_id=b.user_id WHERE membership.content_asset_id=asset.content_asset_id AND membership.tag_id=ANY($${values.push(tagIds)}::uuid[]))`;
      if (assetKinds?.length) sourceJoin += ` AND asset.asset_kind=ANY($${values.push(assetKinds)}::text[])`;
      if (from) sourceJoin += ` AND date_trunc('milliseconds',${timestampColumn}) >= $${values.push(new Date(from).toISOString())}::timestamptz`;
      if (to) sourceJoin += ` AND date_trunc('milliseconds',${timestampColumn}) <= $${values.push(new Date(to).toISOString())}::timestamptz`;
    }
    if (pointIds) {
      sourceJoin += ` JOIN ${chunks} c ON c.build_id=b.id AND c.index_status='ready' AND c.point_id=ANY($4::text[])`;
    }
    const chunkProjection = pointIds ? `,jsonb_build_object(
      'point_id',c.point_id,'ordinal',c.ordinal,'source_start',c.source_start,
      'source_end',c.source_end,'content_hash',c.content_hash) AS chunk` : '';
    const sourceProjection = isAsset ? 'asset.content_asset_revision_id::text AS content_asset_revision_id' : 'b.workspace_id';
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
        ${sourceProjection}${bodyProjection}${chunkProjection}
      FROM ${builds} b ${sourceJoin}
      WHERE b.user_id=$1 AND b.source_type=ANY($2::text[]) AND ($3::text IS NULL OR b.source_id::text=$3)
        ${pointIds ? '' : 'AND b.id=ANY($4::uuid[])'}
        ${isAsset ? '' : `AND ${visibleDocument}`}
        AND b.published AND b.status='ready'
        AND b.snapshot #>> '{target,collection}'=$5
        AND b.snapshot #>> '{target,database}'=$6
        AND b.snapshot #>> '{target,connectionId}'=$7
        AND (b.snapshot->>'indexLayout') IS NOT DISTINCT FROM $8::text
      LIMIT $9`, values)).rows;
  }, budget);
}
