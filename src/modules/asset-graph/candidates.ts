import type pg from 'pg';
import { graphEligibleAssetSql } from '../content-assets/graph-source.js';
import type { SemanticItem } from './matcher.js';
import { keywordPairEvidence, refineVectorPairEvidence } from './keyword.js';
import type { KeywordHit, VectorHit } from './vector-index.js';

export type GraphMatch = {asset_id: string; generation: string; source: string; excerpt: string;
  sourceTitle: string; targetTitle: string; channel: 'vector' | 'keyword'};
type CurrentSource = {asset_id: string; source_version: string; index_generation: string; title: string; semantics: SemanticItem[]};
type GraphCandidateSource = {title: string; terms: string[]};
export const eligibleSource = `${graphEligibleAssetSql('a')} AND s.retire_at IS NULL AND s.indexed AND
  ((s.part='outline' AND a.asset_kind<>'image' AND a.selected_outline_run_id=s.source_version) OR
   (s.part='raw' AND a.asset_kind='image' AND EXISTS (SELECT 1 FROM content_asset_parts p
      WHERE p.content_asset_id=a.content_asset_id AND p.part='raw' AND p.part_revision_id=s.source_version)))`;

export async function findGraphCandidates(db: Pick<pg.Pool,'query'>, user: string, asset: string,
  items: SemanticItem[], directions: VectorHit[][], source: GraphCandidateSource, keywordHits: KeywordHit[]): Promise<GraphMatch[]> {
  const generations = [...new Set([...directions.flat(), ...keywordHits].map(row => row.generation))];
  if (!generations.length) return [];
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
      const row = current.get(hit.generation);
      if (!row || row.asset_id !== hit.assetId || row.source_version !== hit.version || seen.has(hit.assetId)) continue;
      const target = row.semantics[hit.slot];
      if (!target) continue;
      seen.add(hit.assetId);
      const previous = best.get(hit.assetId);
      if (!previous || hit.distance < previous.distance) best.set(hit.assetId, {from, slot: hit.slot, distance: hit.distance,
        match: {asset_id: hit.assetId, generation: hit.generation, source: items[from]!.evidence, excerpt: target.evidence,
          sourceTitle: source.title, targetTitle: row.title, channel: 'vector'}});
      if (seen.size === 8) break;
    }
    perDirection.push([...seen]);
  }
  const ranked = [...best.values()].sort((a,b) => a.distance-b.distance || a.match.asset_id.localeCompare(b.match.asset_id));
  const selected = new Set<Pair>();
  for (const from of items.keys()) {
    const first = ranked.find(pair => pair.from === from && !selected.has(pair))
      ?? perDirection[from]?.map(id => best.get(id)!).find(pair => !selected.has(pair));
    if (first) selected.add(first);
  }
  for (const pair of ranked) selected.add(pair);
  const vectorPairs = [...selected].slice(0, 2 + items.length * 2);
  const candidates = vectorPairs.map(pair => pair.match);
  if (!items.length) return candidates;
  let keywordAdded = false;
  for (const hit of keywordHits) {
    const row = current.get(hit.generation);
    if (!row || row.asset_id !== hit.assetId || row.source_version !== hit.version || !row.semantics.length) continue;
    const pair = vectorPairs.find(candidate => candidate.match.asset_id === hit.assetId);
    if (pair) {
      // Keyword hits represent the entire asset. Keep the original vector slots.
      if (pair.match.generation !== hit.generation) continue;
      const evidence = refineVectorPairEvidence(items[pair.from]!, row.semantics[pair.slot]!, source.terms);
      if (evidence) {
        pair.match.source = evidence.source;
        pair.match.excerpt = evidence.excerpt;
      }
      continue;
    }
    // There may still be vector pairs to refine after the keyword slot is used.
    if (keywordAdded || candidates.length >= 8) continue;
    const evidence = keywordPairEvidence(items, row.semantics, source.terms);
    if (!evidence) continue;
    candidates.push({asset_id: hit.assetId, generation: hit.generation, ...evidence,
      sourceTitle: source.title, targetTitle: row.title, channel: 'keyword'});
    keywordAdded = true;
  }
  return candidates;
}
