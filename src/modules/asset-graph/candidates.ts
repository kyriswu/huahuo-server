import type pg from 'pg';
import { graphEligibleAssetSql } from '../content-assets/graph-source.js';
import { photoIdentitySql } from '../content-assets/photo-gallery.js';
import type { GraphMention, MentionKind } from './matcher.js';

type Database = Pick<pg.PoolClient, 'query'>;
const perMention = 32;
const maxCandidates = 8;

export type GraphMatch = {
  asset_id: string;
  source_revision: string;
  photo_identity: string | null;
  source: string;
  excerpt: string;
};

type Hit = {
  asset_id: string;
  source_revision: string;
  photo_identity: string | null;
  kind: MentionKind;
  source_group: string;
  target_group: string;
  source_start: number;
  source_length: number;
  excerpt: string;
  common: boolean;
};

// Candidate evidence must come from the currently adopted version or the
// saved interpretation of the same gallery, regardless of older recommendations.
export const currentGraphSourceSql = [
  graphEligibleAssetSql('a'),
  "p.part=s.part AND p.part_revision_id=s.source_revision",
  "((s.part='outline' AND a.asset_kind<>'image' AND a.selected_outline_run_id=s.outline_run_id) OR " +
  "(s.part='raw' AND a.asset_kind='image' AND " + photoIdentitySql('a') + "=s.photo_identity))",
].join(' AND ');

export async function findGraphCandidates(db: Database, userId: string, assetId: string,
  source: string, mentions: readonly GraphMention[]): Promise<GraphMatch[]> {
  if (!mentions.length) return [];
  // Each key takes a bounded circular range from the account-scoped index;
  // the extra row indicates that a key has more matches than we sampled.
  const { rows } = await db.query<Hit>([
    "WITH keys AS (SELECT * FROM jsonb_to_recordset($3::jsonb) AS k(" +
      "kind text,match_key text,group_key text,evidence_start integer,evidence_length integer)),",
    "hits AS MATERIALIZED (SELECT k.kind,k.group_key AS source_group,k.evidence_start AS source_start," +
      "k.evidence_length AS source_length,h.* FROM keys k CROSS JOIN LATERAL (",
    " SELECT bounded.*,count(*) OVER()> " + perMention + " AS common," +
      "row_number() OVER(ORDER BY wrapped,asset_id) AS position FROM (",
    "  SELECT * FROM (",
    "   (SELECT m.asset_id,m.group_key AS target_group,m.evidence_start,m.evidence_length,0 AS wrapped",
    "    FROM asset_graph_mentions m WHERE m.user_id=$1 AND m.kind=k.kind AND m.match_key=k.match_key",
    "      AND m.asset_id>$2::uuid ORDER BY m.asset_id LIMIT " + (perMention + 1) + ")",
    "   UNION ALL",
    "   (SELECT m.asset_id,m.group_key AS target_group,m.evidence_start,m.evidence_length,1 AS wrapped",
    "    FROM asset_graph_mentions m WHERE m.user_id=$1 AND m.kind=k.kind AND m.match_key=k.match_key",
    "      AND m.asset_id<$2::uuid ORDER BY m.asset_id LIMIT " + (perMention + 1) + ")",
    "  ) ranges ORDER BY wrapped,asset_id LIMIT " + (perMention + 1),
    " ) bounded) h WHERE h.position<=" + perMention + ")",
    "SELECT h.asset_id,s.source_revision,s.photo_identity,h.kind,h.source_group,h.target_group,h.source_start,h.source_length,h.common,",
    " substring(p.content_markdown FROM h.evidence_start+1 FOR h.evidence_length) AS excerpt",
    "FROM hits h JOIN asset_graph_sources s ON s.user_id=$1 AND s.asset_id=h.asset_id",
    "JOIN content_assets a ON a.user_id=s.user_id AND a.content_asset_id=s.asset_id",
    "JOIN content_asset_parts p ON p.content_asset_id=a.content_asset_id AND p.part=s.part",
    "WHERE " + currentGraphSourceSql,
  ].join('\n'), [userId, assetId, JSON.stringify(mentions)]);
  const sourceChars = Array.from(source);
  const grouped = new Map<string, Hit[]>();
  for (const row of rows) {
    if (!grouped.has(row.asset_id)) grouped.set(row.asset_id, []);
    grouped.get(row.asset_id)!.push(row);
  }
  const ranked: Array<{score: number; match: GraphMatch}> = [];
  for (const hits of grouped.values()) {
    hits.sort((a,b) => Number(a.common) - Number(b.common) || a.source_start - b.source_start);
    const sourceGroups = new Set<string>(), targetGroups = new Set<string>();
    let score = 0;
    let match: GraphMatch | undefined;
    for (const hit of hits) {
      const from = hit.kind + '\0' + hit.source_group, to = hit.kind + '\0' + hit.target_group;
      if (sourceGroups.has(from) || targetGroups.has(to)) continue;
      const sourceExcerpt = sourceChars.slice(hit.source_start, hit.source_start + hit.source_length).join('');
      if (!sourceExcerpt.trim() || !hit.excerpt.trim()) continue;
      sourceGroups.add(from);
      targetGroups.add(to);
      score += hit.common ? 1 : 3;
      match ??= {asset_id: hit.asset_id, source_revision: hit.source_revision, photo_identity: hit.photo_identity,
        source: sourceExcerpt, excerpt: hit.excerpt};
    }
    if (match) ranked.push({score, match});
  }
  return ranked.sort((a,b) => b.score-a.score || a.match.asset_id.localeCompare(b.match.asset_id))
    .slice(0,maxCandidates).map(row => row.match);
}

export async function currentGraphCandidates(db: Database, userId: string, candidates: readonly GraphMatch[]) {
  if (!candidates.length) return [];
  const { rows } = await db.query<{asset_id: string; source_revision: string; photo_identity: string | null}>([
    "SELECT s.asset_id,s.source_revision,s.photo_identity FROM asset_graph_sources s",
    "JOIN content_assets a ON a.user_id=s.user_id AND a.content_asset_id=s.asset_id",
    "JOIN content_asset_parts p ON p.content_asset_id=a.content_asset_id AND p.part=s.part",
    "WHERE s.user_id=$1 AND s.asset_id=ANY($2::uuid[]) AND " + currentGraphSourceSql,
  ].join('\n'), [userId, candidates.map(row => row.asset_id)]);
  return rows.filter(row => candidates.some(candidate => candidate.asset_id === row.asset_id
    && candidate.source_revision === row.source_revision && candidate.photo_identity === row.photo_identity));
}
