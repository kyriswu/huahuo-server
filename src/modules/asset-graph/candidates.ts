import type pg from 'pg';
import { graphEligibleAssetSql } from '../content-assets/graph-source.js';
import type { DisplayPriority, SemanticItem } from './matcher.js';
import { refineVectorPairEvidence } from './keyword.js';
import type { KeywordHit, VectorHit } from './vector-index.js';
import { graphDeepLimit, graphDeepMinDistance, graphDirectLimit, graphDirectVectorLimit, graphKeywordRecallLimit, graphRecallMaxDistance } from './limits.js';

export type GraphMatch = {asset_id: string; generation: string; source: string; excerpt: string;
  sourceTitle: string; targetTitle: string; similarity: number};
export type GraphCandidates = {direct: GraphMatch[]; deep: GraphMatch[]};
export type GraphReviewMatch = GraphMatch & {reviewMask: DisplayPriority};
type CurrentSource = {asset_id: string; source_version: string; index_generation: string; title: string; semantics: SemanticItem[]};
type GraphCandidateSource = {title: string; terms: string[]};
export const eligibleSource = `${graphEligibleAssetSql('a')} AND s.retire_at IS NULL AND s.indexed AND
  ((s.part='outline' AND a.asset_kind<>'image' AND a.selected_outline_run_id=s.source_version) OR
   (s.part='raw' AND a.asset_kind='image' AND EXISTS (SELECT 1 FROM content_asset_parts p
      WHERE p.content_asset_id=a.content_asset_id AND p.part='raw' AND p.part_revision_id=s.source_version)))`;

export async function findGraphCandidates(db: Pick<pg.Pool,'query'>, user: string, asset: string,
  items: SemanticItem[], directions: VectorHit[][], source: GraphCandidateSource, keywordHits: KeywordHit[]): Promise<GraphCandidates> {
  const generations = [...new Set(directions.flat().filter(hit => hit.distance <= graphRecallMaxDistance).map(row => row.generation))];
  if (!generations.length) return {direct: [], deep: []};
  const {rows} = await db.query<CurrentSource>(`SELECT s.asset_id,s.index_generation,s.source_version,s.semantics,a.title
    FROM asset_graph_sources s JOIN content_assets a ON a.content_asset_id=s.asset_id AND a.user_id=s.user_id
    WHERE s.user_id=$1 AND s.asset_id<>$2 AND s.index_generation=ANY($3::bigint[]) AND ${eligibleSource}`,
    [user, asset, generations]);
  const current = new Map(rows.map(row => [row.index_generation, row]));
  type Pair = {match: GraphMatch; from: number; slot: number; distance: number};
  const best = new Map<string, Pair>();
  const perDirection: string[][] = [];
  for (const [from, hits] of directions.entries()) {
    const seen = new Set<string>();
    for (const hit of hits) {
      if (hit.distance > graphRecallMaxDistance || !items[from]) continue;
      const row = current.get(hit.generation);
      if (!row || row.asset_id !== hit.assetId || row.source_version !== hit.version) continue;
      const target = row.semantics[hit.slot];
      if (!target) continue;
      seen.add(hit.assetId);
      const previous = best.get(hit.assetId);
      if (!previous || hit.distance < previous.distance) best.set(hit.assetId, {from, slot: hit.slot, distance: hit.distance,
        match: {asset_id: hit.assetId, generation: hit.generation, source: items[from]!.evidence, excerpt: target.evidence,
          sourceTitle: source.title, targetTitle: row.title, similarity: 1-hit.distance}});
    }
    perDirection.push([...seen]);
  }
  const ranked = [...best.values()].sort((a,b) => a.distance-b.distance || a.match.asset_id.localeCompare(b.match.asset_id));
  const keywordMatches = new Set<string>();
  for (const hit of keywordHits.slice(0, graphKeywordRecallLimit)) {
    const row = current.get(hit.generation);
    if (hit.slot === 0 && row?.asset_id === hit.assetId && row.source_version === hit.version
      && best.get(hit.assetId)?.match.generation === hit.generation) keywordMatches.add(hit.assetId);
  }
  const refine = (pair: Pair) => {
    const target = current.get(pair.match.generation)!.semantics[pair.slot]!;
    const evidence = refineVectorPairEvidence(items[pair.from]!, target, source.terms);
    return evidence ? {...pair.match, ...evidence} : pair.match;
  };
  const top = ranked.slice(0, graphDirectVectorLimit);
  const supplement = ranked.slice(graphDirectVectorLimit).find(pair => keywordMatches.has(pair.match.asset_id));
  if (supplement) top.push(supplement);
  const direct = top.map(pair => keywordMatches.has(pair.match.asset_id) ? refine(pair) : pair.match);

  // Preserve deep ranking, but only review pairs already in the shared candidate pool.
  const deepRanked = ranked.filter(pair => pair.distance > graphDeepMinDistance);
  const deepById = new Map(deepRanked.map(pair => [pair.match.asset_id,pair]));
  const selected = new Set<Pair>();
  for (const from of items.keys()) {
    const first = deepRanked.find(pair => pair.from === from && !selected.has(pair))
      ?? perDirection[from]?.map(id => deepById.get(id)).find(pair => pair && !selected.has(pair));
    if (first) selected.add(first);
  }
  for (const pair of deepRanked) selected.add(pair);
  const directIds = new Set(direct.map(match => match.asset_id));
  const deep = [...selected].slice(0, graphDeepLimit)
    .filter(pair => directIds.has(pair.match.asset_id)).map(refine);
  return {direct, deep};
}

// Preserve deep evidence and order when a pair is selected by both paths.
export function mergeGraphCandidates(candidates: GraphCandidates): GraphReviewMatch[] {
  const merged = new Map<string, GraphReviewMatch>();
  for (const match of candidates.deep.slice(0, graphDeepLimit))
    merged.set(match.asset_id, {...match, reviewMask: 1});
  for (const match of candidates.direct.slice(0, graphDirectLimit)) {
    const existing = merged.get(match.asset_id);
    if (existing) existing.reviewMask = 3;
    else merged.set(match.asset_id, {...match, reviewMask: 2});
  }
  return [...merged.values()];
}
