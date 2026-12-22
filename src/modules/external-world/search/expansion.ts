import type { WorldExpansionPort, WorldHit } from '../../../lib/search-index/world-recall.js';
import type { WorldReader } from '../read.js';
import type { Activation } from './activation.js';
import { hydrate, readCandidates } from './evidence.js';
import type { SearchStats } from './lexical.js';
import { hopBudget, type WorldSearchPlan } from './policy.js';
import { redundant, type Candidate, type Verified } from './ranking.js';

interface Lane {
  bridge:Activation;
  hits:WorldHit[];
  seen:Set<number>;
  more:boolean;
}

export interface ExpansionStats {
  counts:number;
  activationMs:number;
  activated:number;
  newCandidates:number;
  newByHop:[number,number];
}

function interleave(lanes:Lane[], known:Map<number,Candidate>, history:Verified[], cap:number) {
  const selected:Candidate[] = [];
  const seen = new Set<number>();
  const lists = lanes.map(lane=>lane.hits.filter(hit=>known.has(hit.chunkId)));
  const longest = Math.max(...lists.map(list=>list.length));
  for (let i=0;i<longest;i++) {
    for (const list of lists) {
      const next = list[i];
      if (!next || seen.has(next.chunkId)) continue;
      seen.add(next.chunkId);
      const row = known.get(next.chunkId)!;
      if (history.some(old=>redundant(old.hit,row.hit)) || selected.some(old=>redundant(old.hit,row.hit))) continue;
      // Reciprocal-rank ties use the first position in this merged list, never a cross-query BM25 sum.
      const via=lanes.filter(l=>l.hits.some(h=>h.chunkId===next.chunkId)).map(l=>l.bridge);
      selected.push({...row,rank:selected.length+1,via});
      if (selected.length===cap) return selected;
    }
  }
  return selected;
}

export async function expand(reader:WorldReader, index:WorldExpansionPort, plan:WorldSearchPlan,
  terms:Activation[], history:Verified[], cap:number, hop:1|2, stats:SearchStats & ExpansionStats, signal:AbortSignal) {
  const lanes:Lane[] = terms.map(bridge=>({bridge,hits:[],seen:new Set(),more:true}));
  const visited = new Set(history.map(row=>row.hit.id));
  const known = new Map<number,Candidate>();
  let selected:Candidate[] = [];
  for (const window of [hopBudget.first,hopBudget.window]) {
    signal.throwIfAborted();
    const open = lanes.filter(lane=>lane.more);
    stats.queries+=open.length;
    const pages = await Promise.all(open.map(({bridge})=>
      index.follow(plan,bridge.term,terms.filter(other=>other!==bridge).map(t=>t.term),window,signal)));
    const fresh:WorldHit[] = [];
    for (const [i,page] of pages.entries()) {
      const lane = open[i]!;
      lane.more = page.hasMore;
      lane.hits = [];
      for (const hit of page.hits) {
        if (!lane.seen.has(hit.chunkId) && lane.seen.size>=hopBudget.window) { lane.more=true; continue; }
        lane.seen.add(hit.chunkId);
        lane.hits.push(hit);
        if (visited.has(hit.chunkId)) continue;
        visited.add(hit.chunkId);
        fresh.push(hit);
      }
    }
    stats.rawIds+=fresh.length;
    for (const row of await readCandidates(reader,fresh,plan,stats,signal)) known.set(row.hit.id,row);
    selected = interleave(lanes,known,history,cap);
    if (selected.length===cap || !lanes.some(lane=>lane.more)) break;
  }
  const rows = await hydrate(reader,selected,stats,signal);
  for (const row of rows) row.evidence.firstHop=hop;
  stats.newCandidates+=rows.length;
  stats.newByHop[hop-1]=rows.length;
  return {rows,limited:selected.length<cap && lanes.some(lane=>lane.more)};
}
