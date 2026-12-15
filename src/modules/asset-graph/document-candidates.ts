import type pg from 'pg';
import { digest } from '../../lib/crypto.js';
import type { RecallFilter } from '../../lib/search-index/types.js';
import { sameIndexTarget } from '../kb/repository.js';
import type { KbSnapshot } from '../kb/types.js';

type DocumentIndex = Pick<KbSnapshot, 'target' | 'indexLayout'>;
type DocumentMatch = {asset_id: string; source_revision: string; excerpt: string};

const documentBuilds = `FROM asset_graph_visible_profiles p
  JOIN kb_content_asset_hybrid_builds b
    ON b.user_id=p.user_id AND b.source_id=p.asset_id AND b.source_revision=p.source_revision::text`;
const visibleBuild = `p.user_id=$1 AND p.asset_id<>$2 AND p.resource_id IS NOT NULL
  AND b.published AND ${sameIndexTarget('b', 3)}
  AND (b.snapshot->>'indexLayout') IS NOT DISTINCT FROM $6::text`;

export async function documentRecallFilter(pool: pg.Pool, userId: string, sourceAssetId: string,
  {target, indexLayout}: DocumentIndex): Promise<RecallFilter | undefined> {
  const { rows } = await pool.query<{asset_id: string}>(`SELECT p.asset_id ${documentBuilds}
    WHERE ${visibleBuild} AND b.chunk_count>0 LIMIT 129`,
    [userId, sourceAssetId, target.connectionId, target.database, target.collection, indexLayout ?? null]);
  if (!rows.length) return undefined;
  // Authorize all hits again in PostgreSQL, including accounts too large for an ID filter.
  return rows.length <= 128 ? {sourceIds: rows.map(row => row.asset_id)} : {assetKinds: ['file']};
}

export async function readDocumentMatches(pool: pg.Pool, userId: string, sourceAssetId: string,
  {target, indexLayout}: DocumentIndex, pointIds: string[]): Promise<DocumentMatch[]> {
  if (!pointIds.length) return [];
  // The index uses UTF-16 offsets. Doubling supplementary characters for the slice
  // lets PostgreSQL count UTF-16 units and return only the exact indexed passage.
  const excerptSql = String.raw`regexp_replace(
    substr(regexp_replace(left(body,source_end) COLLATE "C",'([\U00010000-\U0010FFFF])','\1\1','g'),
      source_start+1,source_end-source_start),
    '([\U00010000-\U0010FFFF])\1','\1','g')`;
  const { rows } = await pool.query<DocumentMatch & {content_hash: string}>(`SELECT asset_id,source_revision,content_hash,
    ${excerptSql} AS excerpt FROM (
      SELECT DISTINCT ON (p.asset_id) p.asset_id,p.source_revision,c.source_start,c.source_end,c.content_hash,
        raw.content_markdown AS body,array_position($7::text[],c.point_id) AS rank
      ${documentBuilds}
      JOIN kb_content_asset_hybrid_chunks c ON c.build_id=b.id AND c.index_status='ready'
      JOIN content_asset_parts raw ON raw.content_asset_id=p.asset_id AND raw.part='raw' AND raw.part_revision_id=p.source_revision
      WHERE ${visibleBuild} AND c.point_id=ANY($7::text[])
      ORDER BY p.asset_id,rank
    ) matches ORDER BY rank LIMIT 8`,
    [userId, sourceAssetId, target.connectionId, target.database, target.collection, indexLayout ?? null, pointIds]);
  return rows.filter(row => row.excerpt.trim() && digest(row.excerpt) === row.content_hash);
}
