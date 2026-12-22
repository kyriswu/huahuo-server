import type { FastifyBaseLogger } from 'fastify';
import type { AppConfig } from '../../../config/config.js';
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
import { recallCandidates, type SearchStats } from './lexical.js';
import { allowedPlatforms, checkCitation, planSearch, searchBudget, type WorldSearchPlan } from './policy.js';
import { judgeEvidence, instructionVersion, type DecisionStats, type EvidenceJudge } from './decision.js';
import { hydrate, recheckEvidence } from './evidence.js';
import { firstWorks, groupEvidence, rerank } from './ranking.js';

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
    private readonly log?: Pick<FastifyBaseLogger,'info'|'warn'>, private readonly judge?:EvidenceJudge) {}

  async search(principal:WorldPrincipal, input:WorldSearchInput, signal?:AbortSignal):Promise<WorldSearchResult> {
    const plan = planSearch(principal,input);
    const stats:SearchStats & DecisionStats = {queries:0,rawIds:0,missing:0,invisible:0,stale:0,incompatible:0,
      filtered:0,changed:0,blocks:0,batches:0,judgments:0,inputTokens:0,outputTokens:0,unknownUsage:0,decisionMs:0};
    const judge = plan.strategy==='sag2' && principal.allowJev===true ? this.judge : undefined;
    const workload = principal.workload;
    const start = performance.now();
    const result = await bounded(signal, (abort,deadline)=>this.run(plan,workload,judge,stats,abort,deadline),
      judge?.maxQuestions ? searchBudget.sag2Ms : searchBudget.timeoutMs);
    const fields = {event:'world.search',requestedStrategy:plan.strategy,instructionVersion,
      strategy:result.executedStrategy,status:result.status,stopReason:result.stopReason,
      ...stats,items:result.items.length,durationMs:Math.round(performance.now()-start)};
    if (stats.incompatible || stats.modelFailure) this.log?.warn(fields);
    else this.log?.info(fields);
    return result;
  }

  private async run(plan:WorldSearchPlan, workload:string, judge:EvidenceJudge|undefined, stats:SearchStats & DecisionStats,
    signal:AbortSignal, deadline:number):Promise<WorldSearchResult> {
    const {candidates,limited} = await recallCandidates(this.reader,this.recall,plan,stats,signal);
    const scoring = !!judge?.maxQuestions;
    const selected = scoring ? candidates : firstWorks(candidates,plan.limit);
    let rows = await hydrate(this.reader,selected,stats,signal);
    let fallback: 'disabled'|'model_unavailable'|'budget'|undefined;
    let committed = false;
    if (plan.strategy==='sag2' && rows.length && !stats.changed) {
      if (!judge) fallback='disabled';
      else if (!scoring) fallback='model_unavailable';
      else {
        const round = await judgeEvidence(judge,workload,plan.question,rows,stats,deadline,signal);
        rows = await recheckEvidence(this.reader,rows,stats,signal);
        if ('fallback' in round) fallback=round.fallback;
        else if (!stats.changed) {
          rows = rerank(rows,round.scores);
          committed = true;
        }
      }
    }
    signal.throwIfAborted();
    const items = groupEvidence(firstWorks(rows,plan.limit));
    const partial = stats.changed || stats.incompatible ? 'index_changed' : limited ? 'window_limit' : undefined;
    return {requestedStrategy:plan.strategy,executedStrategy:committed?'sag2':'direct',
      scoringRounds:committed?1:0,expansionRounds:0,items,
      status:partial?'partial':fallback?'degraded':items.length?'ok':'empty',
      stopReason:partial ?? fallback ?? (committed?'reranked':items.length?'direct':'no_hits')};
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
  return new WorldSearchService(new ManticoreWorldStore(config.worldSearch),new ManticoreWorldRecall(config.worldSearch),
    logger, config.worldSag2Enabled ? jev : undefined);
}
