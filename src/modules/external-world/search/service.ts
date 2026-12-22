import type { FastifyBaseLogger } from 'fastify';
import type { AppConfig } from '../../../config/config.js';
import { currentApplicationMetrics, observeTaskMetrics } from '../../../plugins/metrics.js';
import { ServiceHttpError } from '../../../integrations/http-client.js';
import { ManticoreWorldStore } from '../../../integrations/search-index/world.js';
import { ManticoreWorldRecall } from '../../../integrations/search-index/world-recall.js';
import { DomainError } from '../../../lib/domain-error.js';
import { SearchIndexError } from '../../../lib/search-index/types.js';
import type { WorldRecallPort } from '../../../lib/search-index/world-recall.js';
import { waitForAbort } from '../../../lib/work-gate.js';
import { WorldConflict } from '../material.js';
import { readWorldCitation, type WorldCitation, type WorldReader } from '../read.js';
import type { WorldPrincipal, WorldSearchInput, WorldSearchResult } from './contracts.js';
import { recallCandidates } from './lexical.js';
import { allowedPlatforms, checkCitation, planSearch, searchBudget, type WorldSearchPlan } from './policy.js';
import { instructionVersion, type EvidenceJudge } from './decision.js';
import { hydrate } from './evidence.js';
import { firstWorks, groupEvidence } from './ranking.js';
import { runSag2, type ExpansionPolicy, type RetrievalStats } from './sag2.js';

async function bounded<T>(caller: AbortSignal | undefined, operation: (signal: AbortSignal,deadline:number) => Promise<T>,
  timeoutMs:number = searchBudget.timeoutMs) {
  const deadline = performance.now() + timeoutMs;
  const timer = AbortSignal.timeout(timeoutMs);
  const signal = caller ? AbortSignal.any([caller,timer]) : timer;
  try {
    signal.throwIfAborted();
    const result = await waitForAbort(operation(signal,deadline),signal);
    signal.throwIfAborted();
    if (performance.now() >= deadline) throw new DomainError(504,'WORLD_SEARCH_TIMEOUT');
    return result;
  } catch (error) {
    if (caller?.aborted) throw new DomainError(499,'WORLD_SEARCH_CANCELLED');
    if (timer.aborted) throw new DomainError(504,'WORLD_SEARCH_TIMEOUT');
    if (error instanceof DomainError) throw error;
    if (error instanceof WorldConflict && error.message === 'WORLD_CITATION_MISMATCH') {
      throw new DomainError(404,'WORLD_CITATION_NOT_FOUND');
    }
    if (error instanceof WorldConflict || error instanceof SyntaxError) {
      throw new DomainError(502,'WORLD_INTEGRITY_MISMATCH');
    }
    if (error instanceof ServiceHttpError || (error instanceof SearchIndexError && !error.retryable)) {
      throw new DomainError(502,'WORLD_SEARCH_DEPENDENCY_INVALID');
    }
    throw new DomainError(503,'WORLD_SEARCH_UNAVAILABLE');
  }
}

export class WorldSearchService {
  constructor(private readonly reader: WorldReader, private readonly recall: WorldRecallPort,
    private readonly log?: Pick<FastifyBaseLogger,'info'|'warn'>, private readonly judge?:EvidenceJudge,
    private readonly expansion?: ExpansionPolicy) {}

  async search(principal:WorldPrincipal, input:WorldSearchInput, signal?:AbortSignal):Promise<WorldSearchResult> {
    const plan = planSearch(principal,input);
    const stats:RetrievalStats = {queries:0,rawIds:0,missing:0,invisible:0,stale:0,incompatible:0,
      counts:0,activationMs:0,activated:0,newCandidates:0,newByHop:[0,0],
      filtered:0,changed:0,blocks:0,batches:0,judgments:0,inputTokens:0,outputTokens:0,unknownUsage:0,decisionMs:0};
    const judge = plan.strategy==='sag2' && principal.allowJev===true ? this.judge : undefined;
    const workload = principal.workload;
    const start = performance.now();
    let result:WorldSearchResult|undefined;
    try {
      result = await bounded(signal, (abort,deadline)=>this.run(plan,workload,judge,stats,abort,deadline),
        judge?.maxQuestions ? searchBudget.sag2Ms : searchBudget.timeoutMs);
    } finally {
      const outcome=result && {executedStrategy:result.executedStrategy,status:result.status,stopReason:result.stopReason};
      observeTaskMetrics(currentApplicationMetrics(),metrics=>
        metrics.recordWorldSearch?.(plan.strategy,outcome,stats,(performance.now()-start)/1000));
    }
    const fields = {event:'world.search',requestedStrategy:plan.strategy,instructionVersion,
      maxHops:judge ? this.expansion?.maxHops ?? 0 : 0,
      strategy:result.executedStrategy,status:result.status,stopReason:result.stopReason,
      scoringRounds:result.scoringRounds,expansionRounds:result.expansionRounds,
      ...stats,items:result.items.length,durationMs:Math.round(performance.now()-start)};
    if (stats.incompatible || stats.modelFailure || result.stopReason==='stats_unavailable') this.log?.warn(fields);
    else this.log?.info(fields);
    return result;
  }

  private async run(plan:WorldSearchPlan, workload:string, judge:EvidenceJudge|undefined, stats:RetrievalStats,
    signal:AbortSignal, deadline:number):Promise<WorldSearchResult> {
    const {candidates,limited} = await recallCandidates(this.reader,this.recall,plan,stats,signal);
    const scoring = !!judge?.maxQuestions;
    const selected = scoring ? candidates : firstWorks(candidates,plan.limit);
    let rows = await hydrate(this.reader,selected,stats,signal);
    let reason:WorldSearchResult['stopReason']=rows.length ? 'direct' : 'no_hits';
    let scoringRounds:WorldSearchResult['scoringRounds']=0;
    let expansionRounds:WorldSearchResult['expansionRounds']=0;
    if (plan.strategy==='sag2' && rows.length && !stats.changed) {
      if (!judge) reason='disabled';
      else if (!scoring) reason='model_unavailable';
      else {
        const result = await runSag2({reader:this.reader,judge,workload,plan,stats,deadline,signal,
          expansion:this.expansion},rows);
        rows=result.rows;
        reason=result.reason;
        scoringRounds=result.rounds;
        expansionRounds=result.hops;
      }
    }
    signal.throwIfAborted();
    const items = groupEvidence(firstWorks(rows,plan.limit));
    const degraded = ['disabled','model_unavailable','stats_unavailable'].includes(reason) ||
      (reason==='budget' && !scoringRounds);
    if (stats.changed || stats.incompatible) reason='index_changed';
    else if (limited && !degraded) reason='window_limit';
    const partial = reason==='index_changed' || reason==='window_limit' || (reason==='budget' && !!scoringRounds);
    return {requestedStrategy:plan.strategy,executedStrategy:scoringRounds?'sag2':'direct',
      scoringRounds,expansionRounds,items,
      status:partial?'partial':degraded?'degraded':items.length?'ok':'empty',stopReason:reason};
  }

  async readCitation(principal: WorldPrincipal, input: WorldCitation, signal?: AbortSignal) {
    const allowed = allowedPlatforms(principal);
    const citation = checkCitation(input);
    return bounded(signal, async abort => {
      const fragment = allowed.length && await readWorldCitation(this.reader,citation,abort,allowed);
      if (!fragment) throw new DomainError(404,'WORLD_CITATION_NOT_FOUND');
      return fragment;
    });
  }
}

export function createWorldSearch(config: AppConfig, logger: FastifyBaseLogger, jev: EvidenceJudge) {
  if (!config.worldSearch) return;
  const index = new ManticoreWorldRecall(config.worldSearch);
  return new WorldSearchService(new ManticoreWorldStore(config.worldSearch),index,
    logger, config.worldSag2Enabled ? jev : undefined,{index,maxHops:config.worldSag2MaxHops ?? 0});
}
