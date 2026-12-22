import type { WorldExpansionPort } from '../../../lib/search-index/world-recall.js';
import { waitForAbort } from '../../../lib/work-gate.js';
import type { WorldReader } from '../read.js';
import { activate, BodyFrequencies, StatisticsUnavailable } from './activation.js';
import type { WorldSearchResult } from './contracts.js';
import { judgeEvidence, type DecisionStats, type EvidenceJudge } from './decision.js';
import { recheckEvidence } from './evidence.js';
import { expand, type ExpansionStats } from './expansion.js';
import type { SearchStats } from './lexical.js';
import { hopBudget, searchBudget, type WorldSearchPlan } from './policy.js';
import { rerank, type Verified } from './ranking.js';

export interface ExpansionPolicy { index:WorldExpansionPort; maxHops:number }
export type RetrievalStats = SearchStats & DecisionStats & ExpansionStats;

function distinct(rows:Verified[]) {
  return [...new Map(rows.map(row=>[row.hit.id,row])).values()];
}

interface Request {
  reader:WorldReader;
  judge:EvidenceJudge;
  workload:string;
  plan:WorldSearchPlan;
  stats:RetrievalStats;
  deadline:number;
  signal:AbortSignal;
  expansion?:ExpansionPolicy;
}

interface Outcome {
  rows:Verified[];
  reason:WorldSearchResult['stopReason'];
  rounds:WorldSearchResult['scoringRounds'];
  hops:WorldSearchResult['expansionRounds'];
}

/** Only a fully judged pool is published. All prior model inputs remain dependencies until the final read. */
export async function runSag2(request:Request, lexical:Verified[]):Promise<Outcome> {
  const {reader,judge,workload,plan,stats,deadline,signal,expansion} = request;
  const initial = await judgeEvidence(judge,workload,plan.question,lexical,stats,deadline,signal);
  const valid = await recheckEvidence(reader,lexical,stats,signal);
  if (stats.changed) return {rows:valid,reason:'index_changed',rounds:0,hops:0};
  if ('fallback' in initial) return {rows:valid,reason:initial.fallback,rounds:0,hops:0};
  let ranked = rerank(lexical,initial.scores);
  if (!expansion?.maxHops) return {rows:ranked,reason:'reranked',rounds:1,hops:0};

  const history = new Map(lexical.map(row=>[row.hit.id,row]));
  const frequencies = new BodyFrequencies(expansion.index);
  const expanded = new Map<number,Verified>();
  const used = new Set<string>();
  let reason:Outcome['reason'] = 'hop_limit';
  let hops:Outcome['hops'] = 0;
  const remaining = Math.floor(deadline-performance.now()-searchBudget.reserveMs);
  if (remaining<1) return {rows:ranked,reason:'budget',rounds:1,hops};
  const timer=AbortSignal.timeout(remaining);
  const siblings=new AbortController();
  const work=AbortSignal.any([signal,timer,siblings.signal]);
  let limited=false;

  for (const hop of [1,2] as const) {
    if (hop>expansion.maxHops) break;
    const seeds = ranked.filter(row=>!expanded.has(row.hit.id) && (row.evidence.evidenceScore ?? 0)>0)
      .slice(0,hopBudget.seeds);
    if (!seeds.length) { reason='no_seed'; break; }
    for (const seed of seeds) expanded.set(seed.hit.id,seed);
    const retained = distinct([...lexical.slice(0,hopBudget.protected),...expanded.values()]);
    const cap = Math.min(searchBudget.pool-retained.length,hop===2 ? hopBudget.lastNew : searchBudget.pool);
    try {
      work.throwIfAborted();
      const start=performance.now();
      const bridges = await waitForAbort(activate(plan,seeds,used,frequencies,work),work)
        .finally(()=>{
          stats.counts=frequencies.calls;
          stats.activationMs+=Math.round(performance.now()-start);
        });
      if (!bridges.length) { reason='no_term'; break; }
      for (const bridge of bridges) used.add(bridge.term);
      stats.activated+=bridges.length;
      const next = await waitForAbort(expand(reader,expansion.index,plan,bridges,[...history.values()],cap,hop,stats,work),work);
      limited ||= next.limited;
      if (stats.changed) { reason='index_changed'; break; }
      if (!next.rows.length) { reason='no_new_hit'; break; }
      const pool = distinct([...retained,...next.rows,...ranked]).slice(0,searchBudget.pool);
      const shared = hop===1 ? distinct([...expanded.values(),...next.rows.slice(0,2)]) : ranked.slice(0,4);
      // Recheck old participants too. A seed could have been withdrawn while the branches were running.
      await waitForAbort(recheckEvidence(reader,[...history.values(),...next.rows],stats,work),work);
      if (stats.changed) { reason='index_changed'; break; }
      work.throwIfAborted();
      // The judge owns the same soft deadline and accounts for every unfinished batch.
      const round = await judgeEvidence(judge,workload,plan.question,pool,stats,deadline,signal,{hop,shared});
      if ('fallback' in round) { reason=round.fallback; break; }
      for (const row of next.rows) history.set(row.hit.id,row);
      ranked=rerank(pool,round.scores);
      hops=hop;
      if (hop<expansion.maxHops) {
        await waitForAbort(recheckEvidence(reader,[...history.values()],stats,work),work);
        if (stats.changed) { reason='index_changed'; break; }
      }
    } catch (error) {
      siblings.abort();
      signal.throwIfAborted();
      if (timer.aborted && error===timer.reason) { reason='budget'; break; }
      if (error instanceof StatisticsUnavailable) { reason='stats_unavailable'; break; }
      throw error;
    }
  }
  // Use the reserved interval and the original signal even when expansion has timed out.
  const current = await recheckEvidence(reader,[...history.values()],stats,signal);
  if (stats.changed) {
    const safe = new Set(current.map(row=>row.hit.id));
    return {rows:lexical.filter(row=>safe.has(row.hit.id)),reason:'index_changed',rounds:0,hops:0};
  }
  if (limited && ['hop_limit','no_seed','no_new_hit','no_term'].includes(reason)) reason='window_limit';
  return {rows:ranked,reason,rounds:hops===2?3:hops===1?2:1,hops};
}
