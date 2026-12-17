import type pg from 'pg';
import { graphEligibleAssetSql } from '../content-assets/graph-source.js';
import type { GraphMention, MentionKind } from './matcher.js';

type Database = Pick<pg.PoolClient, 'query'>;
const perMention = 32;
const maxCandidates = 8;

export type GraphMatch = {
  asset_id: string;
  source: string;
  excerpt: string;
};

type Hit = {
  asset_id: string;
  kind: MentionKind;
  source_group: string;
  target_group: string;
  source_excerpt: string;
  excerpt: string;
  common: boolean;
  exact: boolean;
};

// Previously accepted excerpts remain available through normal edits.
const eligibleAsset = graphEligibleAssetSql('a');

export async function findGraphCandidates(db: Database, userId: string, assetId: string,
  mentions: readonly GraphMention[]): Promise<GraphMatch[]> {
  if (!mentions.length) return [];
  // Each key takes a bounded circular range from the account-scoped index;
  // the extra row indicates that a key has more matches than we sampled.
  const { rows } = await db.query<Hit>([
    "WITH keys AS (SELECT * FROM jsonb_to_recordset($3::jsonb) AS k(" +
      "kind text,match_key text,group_key text,excerpt text)),",
    "hits AS MATERIALIZED (SELECT k.kind,k.group_key AS source_group,k.excerpt AS source_excerpt," +
      "(k.match_key=k.group_key AND k.match_key=h.target_group) AS exact," +
      "h.* FROM keys k CROSS JOIN LATERAL (",
    " SELECT bounded.*,count(*) OVER()> " + perMention + " AS common," +
      "row_number() OVER(ORDER BY wrapped,asset_id) AS position FROM (",
    "  SELECT * FROM (",
    "   (SELECT m.asset_id,m.group_key AS target_group,m.excerpt,0 AS wrapped",
    "    FROM asset_graph_mentions m WHERE m.user_id=$1 AND m.kind=k.kind AND m.match_key=k.match_key",
    "      AND m.asset_id>$2::uuid ORDER BY m.asset_id LIMIT " + (perMention + 1) + ")",
    "   UNION ALL",
    "   (SELECT m.asset_id,m.group_key AS target_group,m.excerpt,1 AS wrapped",
    "    FROM asset_graph_mentions m WHERE m.user_id=$1 AND m.kind=k.kind AND m.match_key=k.match_key",
    "      AND m.asset_id<$2::uuid ORDER BY m.asset_id LIMIT " + (perMention + 1) + ")",
    "  ) ranges ORDER BY wrapped,asset_id LIMIT " + (perMention + 1),
    " ) bounded) h WHERE h.position<=" + perMention + ")",
    "SELECT h.asset_id,h.kind,h.source_group,h.target_group,h.source_excerpt,h.common,h.exact,h.excerpt",
    "FROM hits h JOIN content_assets a ON a.user_id=$1 AND a.content_asset_id=h.asset_id",
    "WHERE " + eligibleAsset,
  ].join('\n'), [userId, assetId, JSON.stringify(mentions)]);
  const grouped = new Map<string, Hit[]>();
  for (const row of rows) {
    if (!grouped.has(row.asset_id)) grouped.set(row.asset_id, []);
    grouped.get(row.asset_id)!.push(row);
  }
  const ranked: Array<{score: number; match: GraphMatch}> = [];
  for (const hits of grouped.values()) {
    hits.sort((a,b) => Number(b.exact) - Number(a.exact) || Number(a.common) - Number(b.common));
    const sourceGroups = new Set<string>(), targetGroups = new Set<string>();
    let score = 0;
    let match: GraphMatch | undefined;
    for (const hit of hits) {
      const from = hit.kind + '\0' + hit.source_group, to = hit.kind + '\0' + hit.target_group;
      if (sourceGroups.has(from) || targetGroups.has(to)) continue;
      const sourceExcerpt = hit.source_excerpt;
      if (!sourceExcerpt.trim() || !hit.excerpt.trim()) continue;
      sourceGroups.add(from);
      targetGroups.add(to);
      score += (hit.common ? 1 : 3) + (hit.exact ? 3 : 0);
      match ??= {asset_id: hit.asset_id,
        source: sourceExcerpt, excerpt: hit.excerpt};
    }
    if (match) ranked.push({score, match});
  }
  return ranked.sort((a,b) => b.score-a.score || a.match.asset_id.localeCompare(b.match.asset_id))
    .slice(0,maxCandidates).map(row => row.match);
}

export async function currentGraphCandidates(db: Database, userId: string, candidates: readonly GraphMatch[]) {
  if (!candidates.length) return [];
  const { rows } = await db.query<{asset_id: string}>([
    "SELECT a.content_asset_id AS asset_id FROM content_assets a",
    "WHERE a.user_id=$1 AND a.content_asset_id=ANY($2::uuid[]) AND " + eligibleAsset,
  ].join('\n'), [userId, candidates.map(row => row.asset_id)]);
  return rows;
}
