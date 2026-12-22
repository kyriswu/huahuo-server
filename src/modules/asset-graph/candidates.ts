import type pg from 'pg';
import { graphEligibleAssetSql } from '../content-assets/graph-source.js';
import type { SemanticItem } from './matcher.js';
import { refineVectorPairEvidence } from './keyword.js';
import type { VectorHit } from './vector-index.js';
import { graphDeepLimit, graphDirectLimit, graphDirectMaxDistance, graphRecallMaxDistance } from './limits.js';

export type GraphMatch = {asset_id: string; generation: string; source: string; excerpt: string;
  sourceTitle: string; targetTitle: string; similarity: number};
export type GraphCandidates = {direct: GraphMatch[]; deep: GraphMatch[]};
type CurrentSource = {asset_id: string; source_version: string; index_generation: string; title: string; semantics: SemanticItem[]};
type GraphCandidateSource = {title: string; terms: string[]};
export const eligibleSource = `${graphEligibleAssetSql('a')} AND s.retire_at IS NULL AND s.indexed AND
  ((s.part='outline' AND a.asset_kind<>'image' AND a.selected_outline_run_id=s.source_version) OR
   (s.part='raw' AND a.asset_kind='image' AND EXISTS (SELECT 1 FROM content_asset_parts p
      WHERE p.content_asset_id=a.content_asset_id AND p.part='raw' AND p.part_revision_id=s.source_version)))`;

export async function findGraphCandidates(db: Pick<pg.Pool,'query'>, user: string, asset: string,
  items: SemanticItem[], directions: VectorHit[][], source: GraphCandidateSource): Promise<GraphCandidates> {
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
  // Strong vector matches become direct edges without a model. A match
  // above this threshold cannot consume a deep review slot, even if capped.
  const direct = ranked.filter(pair => pair.distance <= graphDirectMaxDistance).slice(0, graphDirectLimit);
  const deepRanked = ranked.filter(pair => pair.distance > graphDirectMaxDistance);
  const deepById = new Map(deepRanked.map(pair => [pair.match.asset_id,pair]));
  const selected = new Set<Pair>();
  for (const from of items.keys()) {
    const first = deepRanked.find(pair => pair.from === from && !selected.has(pair))
      ?? perDirection[from]?.map(id => deepById.get(id)).find(pair => pair && !selected.has(pair));
    if (first) selected.add(first);
  }
  for (const pair of deepRanked) selected.add(pair);
  const deep = [...selected].slice(0, graphDeepLimit).map(pair => {
    const target = current.get(pair.match.generation)!.semantics[pair.slot]!;
    const evidence = refineVectorPairEvidence(items[pair.from]!, target, source.terms);
    return evidence ? {...pair.match, ...evidence} : pair.match;
  });
  return {direct: direct.map(pair => pair.match), deep};
}
