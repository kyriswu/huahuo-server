import type { WorldArticle, WorldChunk } from '../../../integrations/search-index/world.js';
import type { WorldHit } from '../../../lib/search-index/world-recall.js';
import { ensure, indexSpec } from '../material.js';
import { locateFragment, restoreFragment, visibleHeads, type WorldReader } from '../read.js';
import type { WorldSearchPlan } from './policy.js';
import type { Candidate, Verified } from './ranking.js';

export interface EvidenceStats {
  missing: number;
  invisible: number;
  stale: number;
  incompatible: number;
  filtered: number;
  changed: number;
  blocks: number;
}

function inRange(plan: WorldSearchPlan, ms:number) {
  if (plan.publishedFromMs === undefined && plan.publishedBeforeMs === undefined) return true;
  return ms > 0 && ms >= (plan.publishedFromMs ?? 0) &&
    (plan.publishedBeforeMs === undefined || ms < plan.publishedBeforeMs);
}

function unchanged(before: WorldArticle, after?: WorldArticle): after is WorldArticle {
  return !!after && after.active_build_id === before.active_build_id && after.input_hash === before.input_hash &&
    after.index_spec === before.index_spec && after.material_state === 'complete' &&
    after.platform === before.platform && after.published_ms === before.published_ms;
}

/** Read the index prefix by ID, then check each work once. Never hydrate raw search response text. */
export async function readCandidates(reader: WorldReader, hits: WorldHit[], plan: WorldSearchPlan,
  stats: EvidenceStats, signal: AbortSignal) {
  if (!hits.length) return [];
  const rows = await reader.readChunks(hits.map(h=>h.chunkId),signal);
  const chunks = new Map<number,WorldChunk>(rows.map(row=>[row.id,row]));
  const heads = await visibleHeads(reader,rows.map(row=>row.article_id),signal);
  const candidates: Candidate[] = [];
  for (const {chunkId,rank} of hits) {
    const hit = chunks.get(chunkId);
    if (!hit) { stats.missing++; continue; }
    const head = heads.get(hit.article_id);
    if (!head) { stats.invisible++; continue; }
    if (!head.active_build_id || head.active_build_id !== hit.build_id || head.material_state !== 'complete') {
      stats.stale++;
      continue;
    }
    if (head.index_spec !== indexSpec) { stats.incompatible++; continue; }
    const platform = plan.platforms.find(p=>p===head.platform);
    if (!platform || !inRange(plan,head.published_ms) ||
        hit.platform !== platform || hit.published_ms !== head.published_ms) {
      stats.filtered++;
      continue;
    }
    candidates.push({hit,head,platform,rank});
  }
  return candidates;
}

export async function hydrate(reader: WorldReader, selected: Candidate[],
  stats: EvidenceStats, signal: AbortSignal):Promise<Verified[]> {
  if (!selected.length) return [];
  const locations = selected.map(row=>({...row,location:locateFragment(row.head,row.hit)}));
  const keys = [...new Set(locations.flatMap(row=>row.location.range))];
  stats.blocks += keys.length;
  const blocks = new Map((await reader.readBlocks(keys,signal)).map(row=>[row.id,row]));
  // Restore only after the final marker read. A removed build may already have lost its blocks.
  const current = await visibleHeads(reader,selected.map(c=>c.head.article_id),signal);
  return locations.flatMap(({location,...candidate}) => {
    const latest = current.get(candidate.head.article_id);
    if (!unchanged(candidate.head,latest)) { stats.changed++; return []; }
    const source = location.range.map(id => {
      const block = blocks.get(id);
      ensure(block);
      return block;
    });
    const {text,...citation} = restoreFragment(location,source);
    return [{...candidate, evidence:{text,citation,firstHop:0 as const,origin:location.part.origin,rank:candidate.rank}}];
  });
}

/** Every candidate influenced the shared model state, including ones below the output limit. */
export async function recheckEvidence(reader: WorldReader, rows: Verified[], stats: EvidenceStats, signal: AbortSignal) {
  const current = await visibleHeads(reader,rows.map(row=>row.head.article_id),signal);
  const valid = rows.filter(row=>unchanged(row.head,current.get(row.head.article_id)));
  stats.changed += rows.length-valid.length;
  return valid;
}
