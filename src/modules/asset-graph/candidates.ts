import type pg from 'pg';
import { graphEligibleAssetSql } from '../content-assets/graph-source.js';
import { evidenceFragments } from './fragments.js';
import type { GraphMention, MentionKind } from './matcher.js';

type Database = Pick<pg.PoolClient, 'query'>;
const perMention = 32;
const scanPerDirection = 2 * perMention + 1;
const maxCandidates = 8;

export type GraphMatch = {
  asset_id: string;
  kind?: MentionKind;
  match_key?: string;
  via?: 'term' | 'text' | 'neighbor';
  source: string;
  excerpt: string;
};

type Hit = {
  asset_id: string;
  kind: MentionKind;
  match_key: string;
  source_group: string;
  target_group: string;
  source_excerpt: string;
  excerpt: string;
  common: boolean;
  exact: boolean;
};

// Previously accepted excerpts remain available through normal edits.
const eligibleAsset = graphEligibleAssetSql('a');

async function findTermCandidates(db: Database, userId: string, assetId: string,
  mentions: readonly GraphMention[]): Promise<GraphMatch[]> {
  if (!mentions.length) return [];
  // Read a little beyond each candidate window so hidden assets cannot occupy
  // all 32 places. Keep a hard bound on index work even with many hidden hits.
  const { rows } = await db.query<Hit>([
    "WITH keys AS (SELECT * FROM jsonb_to_recordset($3::jsonb) AS k(" +
      "kind text,match_key text,group_key text,excerpt text)),",
    "hits AS MATERIALIZED (SELECT k.kind,k.match_key,k.group_key AS source_group,k.excerpt AS source_excerpt," +
      "(k.match_key=k.group_key AND k.match_key=h.target_group) AS exact," +
      "h.* FROM keys k CROSS JOIN LATERAL (",
    " SELECT bounded.*,count(*) OVER()> " + perMention + " AS common," +
      "row_number() OVER(ORDER BY wrapped,asset_id) AS position FROM (",
    "  SELECT ranges.* FROM (",
    "   (SELECT m.asset_id,m.group_key AS target_group,m.excerpt,0 AS wrapped",
    "    FROM asset_graph_mentions m WHERE m.user_id=$1 AND m.kind=k.kind AND m.match_key=k.match_key",
    "      AND m.asset_id>$2::uuid ORDER BY m.asset_id LIMIT " + scanPerDirection + ")",
    "   UNION ALL",
    "   (SELECT m.asset_id,m.group_key AS target_group,m.excerpt,1 AS wrapped",
    "    FROM asset_graph_mentions m WHERE m.user_id=$1 AND m.kind=k.kind AND m.match_key=k.match_key",
    "      AND m.asset_id<$2::uuid ORDER BY m.asset_id LIMIT " + scanPerDirection + ")",
    "  ) ranges JOIN content_assets a ON a.user_id=$1 AND a.content_asset_id=ranges.asset_id",
    "  WHERE " + eligibleAsset + " ORDER BY wrapped,asset_id LIMIT " + (perMention + 1),
    " ) bounded) h WHERE h.position<=" + perMention + ")",
    "SELECT h.asset_id,h.kind,h.match_key,h.source_group,h.target_group,h.source_excerpt,h.common,h.exact,h.excerpt",
    "FROM hits h",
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
      match ??= {asset_id: hit.asset_id, kind: hit.kind, match_key: hit.match_key,
        source: sourceExcerpt, excerpt: hit.excerpt};
    }
    if (match) ranked.push({score, match});
  }
  return ranked.sort((a,b) => b.score-a.score || a.match.asset_id.localeCompare(b.match.asset_id))
    .slice(0,maxCandidates).map(row => row.match);
}

// Two limited index ranges per fragment echo the existing term lookup. The
// count is a saturated frequency signal, not an account-wide count query.
async function findTextCandidates(db: Database, userId: string, assetId: string, evidence: string) {
  const fragments = evidenceFragments(evidence);
  if (!fragments.length) return [];
  const {rows} = await db.query<{asset_id: string; excerpt: string}>([
    'WITH hits AS MATERIALIZED (SELECT k.fragment,h.asset_id,h.common FROM unnest($3::text[]) k(fragment)',
    'CROSS JOIN LATERAL (SELECT bounded.asset_id,count(*) OVER()>16 AS common,',
    'row_number() OVER(ORDER BY wrapped,asset_id) AS position FROM (',
    'SELECT ranges.* FROM (',
    '(SELECT f.asset_id,0 AS wrapped FROM asset_graph_fragments f WHERE f.user_id=$1',
    'AND f.fragment=k.fragment AND f.asset_id>$2::uuid ORDER BY f.asset_id LIMIT 33)',
    'UNION ALL (SELECT f.asset_id,1 AS wrapped FROM asset_graph_fragments f WHERE f.user_id=$1',
    'AND f.fragment=k.fragment AND f.asset_id<$2::uuid ORDER BY f.asset_id LIMIT 33)',
    ') ranges JOIN content_assets a ON a.user_id=$1 AND a.content_asset_id=ranges.asset_id',
    'WHERE ' + eligibleAsset + ' ORDER BY wrapped,asset_id LIMIT 17',
    ') bounded) h WHERE h.position<=16),',
    'ranked AS (SELECT asset_id,sum(CASE WHEN common THEN 0.25 ELSE 1 END) AS score FROM hits',
    'GROUP BY asset_id HAVING bool_or(NOT common) OR count(*)>=2 ORDER BY score DESC,asset_id LIMIT 16)',
    'SELECT ranked.asset_id,s.evidence AS excerpt FROM ranked',
    'JOIN asset_graph_sources s ON s.user_id=$1 AND s.asset_id=ranked.asset_id',
    'WHERE s.evidence IS NOT NULL ORDER BY ranked.score DESC,ranked.asset_id',
  ].join('\n'),[userId,assetId,fragments]);
  return rows.map(row => ({...row,source:evidence,via:'text' as const}));
}

// Explore at most four existing neighbors for each of two strong seeds.
// Both edge directions are indexed; no recursive traversal or graph rebuild.
async function findNeighborCandidates(db: Database, userId: string, assetId: string,
  seeds: readonly GraphMatch[], evidence: string) {
  if (!seeds.length) return [];
  const {rows} = await db.query<{asset_id:string;excerpt:string}>([
    'WITH neighbors AS MATERIALIZED (SELECT n.asset_id,min(seed.ord) AS priority FROM',
    'unnest($3::uuid[]) WITH ORDINALITY seed(id,ord) CROSS JOIN LATERAL (',
    'SELECT DISTINCT direction.asset_id FROM (',
    '(SELECT dst AS asset_id FROM asset_graph_recommendations WHERE user_id=$1 AND src=seed.id ORDER BY dst LIMIT 4)',
    'UNION ALL (SELECT src AS asset_id FROM asset_graph_recommendations WHERE user_id=$1 AND dst=seed.id ORDER BY src LIMIT 4)',
    ') direction WHERE direction.asset_id<>$2::uuid ORDER BY direction.asset_id LIMIT 4',
    ') n GROUP BY n.asset_id)',
    'SELECT n.asset_id,s.evidence AS excerpt FROM neighbors n',
    'JOIN content_assets a ON a.user_id=$1 AND a.content_asset_id=n.asset_id',
    'JOIN asset_graph_sources s ON s.user_id=$1 AND s.asset_id=n.asset_id',
    'WHERE ' + eligibleAsset + ' AND s.evidence IS NOT NULL ORDER BY n.priority,n.asset_id',
  ].join('\n'),[userId,assetId,seeds.slice(0,2).map(seed=>seed.asset_id)]);
  return rows.map(row => ({...row,source:evidence,via:'neighbor' as const}));
}

function nearDuplicate(left: ReadonlySet<string>, right: ReadonlySet<string>) {
  if (!left.size || !right.size) return false;
  const overlap = [...left].filter(key=>right.has(key)).length;
  return overlap / (left.size + right.size - overlap) >= 0.8;
}

export async function findGraphCandidates(db: Database, userId: string, assetId: string,
  mentions: readonly GraphMention[], evidence: string | null): Promise<GraphMatch[]> {
  if (!mentions.length) return [];
  const direct = await findTermCandidates(db,userId,assetId,mentions);
  if (!evidence) return direct;
  const text = await findTextCandidates(db,userId,assetId,evidence);
  const neighbors = await findNeighborCandidates(db,userId,assetId,direct,evidence);
  const result = direct.slice(0,6);
  const seen = new Set(result.map(candidate=>candidate.asset_id));
  const directIds = new Set(direct.map(candidate=>candidate.asset_id));
  const signatures = result.map(candidate=>new Set(evidenceFragments(candidate.excerpt)));
  const append = (candidate: GraphMatch) => {
    if (seen.has(candidate.asset_id) || result.length>=maxCandidates) return;
    seen.add(candidate.asset_id);
    result.push(candidate);
    signatures.push(new Set(evidenceFragments(candidate.excerpt)));
  };
  // Preserve a slot for each available discovery route. Defer near-duplicate
  // excerpts to the end, and lend unused slots to the other route.
  const exploratory = [...text.filter(candidate=>!directIds.has(candidate.asset_id)),
    ...neighbors.filter(candidate=>!directIds.has(candidate.asset_id))];
  const deferred: GraphMatch[] = [];
  const firstNeighbor = exploratory.find(candidate=>candidate.via==='neighbor'
    && !signatures.some(signature=>nearDuplicate(signature,new Set(evidenceFragments(candidate.excerpt)))));
  for (const candidate of [ ...exploratory.slice(0,1), ...(firstNeighbor ? [firstNeighbor] : []), ...exploratory ]) {
    if (seen.has(candidate.asset_id) || result.length>=maxCandidates) continue;
    const signature = new Set(evidenceFragments(candidate.excerpt));
    if (signatures.some(other=>nearDuplicate(signature,other))) {
      deferred.push(candidate);
      continue;
    }
    append(candidate);
  }
  for (const candidate of [...direct.slice(6),...deferred]) append(candidate);
  return result;
}
