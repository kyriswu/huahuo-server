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
import { directSearch, type SearchStats } from './lexical.js';
import { allowedPlatforms, checkCitation, planSearch, searchBudget } from './policy.js';

async function bounded<T>(caller: AbortSignal | undefined, operation: (signal: AbortSignal) => Promise<T>) {
  const deadline = performance.now() + searchBudget.timeoutMs;
  const timer = AbortSignal.timeout(searchBudget.timeoutMs);
  const signal = caller ? AbortSignal.any([caller,timer]) : timer;
  try {
    signal.throwIfAborted();
    const result = await waitForAbort(operation(signal),signal);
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
    private readonly log?: Pick<FastifyBaseLogger,'info'|'warn'>) {}

  async search(principal:WorldPrincipal, input:WorldSearchInput, signal?:AbortSignal):Promise<WorldSearchResult> {
    const plan = planSearch(principal,input);
    const stats:SearchStats = {queries:0,rawIds:0,missing:0,invisible:0,stale:0,incompatible:0,filtered:0,changed:0,blocks:0};
    const start = performance.now();
    const result = await bounded(signal, abort=>directSearch(this.reader,this.recall,plan,stats,abort));
    const fields = {event:'world.search',strategy:result.executedStrategy,status:result.status,stopReason:result.stopReason,
      ...stats,items:result.items.length,durationMs:Math.round(performance.now()-start)};
    if (stats.incompatible) this.log?.warn(fields);
    else this.log?.info(fields);
    return result;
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

export function createWorldSearch(config: AppConfig, logger: FastifyBaseLogger) {
  if (!config.worldSearch) return;
  return new WorldSearchService(new ManticoreWorldStore(config.worldSearch),new ManticoreWorldRecall(config.worldSearch),logger);
}
