import type { WorldArticle, WorldChunk } from '../../../integrations/search-index/world.js';
import type { Platform } from '../../collection-config/plan.js';
import type { WorldEvidence, WorldSearchItem } from './contracts.js';
import { searchBudget } from './policy.js';

export interface Candidate {
  hit: WorldChunk;
  head: WorldArticle;
  platform: Platform;
  rank: number;
}

function redundant(a: WorldChunk, b: WorldChunk) {
  if (a.part !== b.part) return false;
  const overlap = Math.min(a.end_utf16,b.end_utf16) - Math.max(a.start_utf16,b.start_utf16);
  return overlap >= 0.8 * Math.min(a.end_utf16-a.start_utf16,b.end_utf16-b.start_utf16);
}

/** Protect distinct works at the pool boundary. Within the selection retain engine order. */
export function selectCandidates(rows: Candidate[], limit: number): Candidate[] {
  const primary: Candidate[] = [], secondary: Candidate[] = [];
  const perWork = new Map<number,WorldChunk[]>();
  for (const candidate of rows) {
    const {hit} = candidate;
    const kept = perWork.get(hit.article_id) ?? [];
    if (kept.length >= searchBudget.perArticle || kept.some(other => redundant(hit,other))) continue;
    (kept.length ? secondary : primary).push(candidate);
    kept.push(hit);
    perWork.set(hit.article_id,kept);
  }
  const required = primary.slice(0,limit);
  const rest = [...primary.slice(limit),...secondary].sort((a,b) => a.rank-b.rank);
  return [...required,...rest.slice(0,searchBudget.pool-required.length)].sort((a,b) => a.rank-b.rank);
}

export type Verified = Candidate & {evidence:WorldEvidence};

export function rerank(rows: Verified[], scores: number[]): Verified[] {
  return rows.map((row,i)=>({...row,evidence:{...row.evidence,evidenceScore:scores[i]!}}))
    .sort((a,b)=>b.evidence.evidenceScore-a.evidence.evidenceScore || a.rank-b.rank || a.hit.id-b.hit.id);
}

export function firstWorks<T extends Candidate>(rows: T[], limit: number) {
  const ids = new Set<number>();
  return rows.filter(({hit}) => {
    if (ids.size < limit) ids.add(hit.article_id);
    return ids.has(hit.article_id);
  });
}

export function groupEvidence(rows: Verified[]) {
  const works = new Map<number,WorldSearchItem>();
  for (const [i,{head,platform,evidence}] of rows.entries()) {
    let item = works.get(head.article_id);
    if (!item) {
      item = {articleId:String(head.article_id), title:head.title_raw, sourceUrl:head.source_url,
        platform, publishedMs:head.published_ms || null, evidence:[]};
      works.set(head.article_id,item);
    }
    item.evidence.push({...evidence,rank:i+1});
  }
  return [...works.values()];
}
