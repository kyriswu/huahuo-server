import { Value } from '@sinclair/typebox/value';
import { DomainError } from '../../../lib/domain-error.js';
import { worldRecallLimits, worldToken, type WorldLexicalPlan } from '../../../lib/search-index/world-recall.js';
import { platforms, type Platform } from '../../collection-config/plan.js';
import { maxArticleId, validId, worldTerms } from '../material.js';
import type { WorldCitation } from '../read.js';
import { worldSearchBody, worldCitationBody, type WorldPrincipal } from './contracts.js';

export const searchBudget = { timeoutMs: 1500, sag2Ms: 8000, reserveMs: 500, pool: 16, perArticle: 2 } as const;
export const hopBudget = { seeds:2, terms:4, shortlist:8, questionTerms:8, protected:3, lastNew:5,
  first:12, window:24, counts:25, concurrent:4 } as const;
const fillers = new Set(['的','了','吗','呢','如何','什么','为什么','怎么','哪些','是否','请问','怎样']);
const invalid = () => new DomainError(400, 'WORLD_SEARCH_INVALID');

export function allowedPlatforms(principal: WorldPrincipal): readonly Platform[] {
  if (!principal?.workload?.trim() || !Array.isArray(principal.platforms) ||
      !principal.platforms.every(p => platforms.includes(p))) throw new DomainError(403, 'FORBIDDEN');
  return Object.freeze(platforms.filter(p => principal.platforms.includes(p)));
}

export interface WorldSearchPlan extends WorldLexicalPlan {
  readonly platforms: readonly Platform[];
  readonly limit: number;
  readonly question: string;
  readonly strategy: 'direct' | 'sag2';
}

export function planSearch(principal: WorldPrincipal, input: unknown): WorldSearchPlan {
  const allowed = allowedPlatforms(principal);
  if (!Value.Check(worldSearchBody, input)) throw invalid();
  const {publishedFromMs, publishedBeforeMs, platforms: requested, limit = 5} = input;
  const query = input.query.trim();
  if (!query || /\p{Cc}/u.test(query) || Buffer.from(query).toString() !== query ||
      (publishedFromMs !== undefined && publishedBeforeMs !== undefined && publishedFromMs >= publishedBeforeMs)) {
    throw invalid();
  }
  // ICU may keep punctuation inside a word (emails, decimals). Never forward an operator.
  const parts = worldTerms(query).split(/[^\p{L}\p{M}\p{N}]+/u);
  const tokens = [...new Set(parts.filter(t => worldToken.test(t) && !fillers.has(t)))];
  if (!tokens.length || tokens.some(token => [...token].length > 64)) throw invalid();
  if (tokens.length > worldRecallLimits.terms) {
    const priority = (s: string) => /\p{N}/u.test(s) ? 2 : s.length > 1 ? 1 : 0;
    tokens.sort((a,b) => priority(b) - priority(a));
  }
  return Object.freeze({
    question:query, strategy:input.strategy ?? 'direct',
    terms: Object.freeze(tokens.slice(0, worldRecallLimits.terms)), limit,
    platforms: Object.freeze(allowed.filter(p => !requested || requested.includes(p))),
    publishedFromMs, publishedBeforeMs,
  });
}

export function checkCitation(input: unknown): WorldCitation {
  if (!Value.Check(worldCitationBody, input) || !validId(Number(input.articleId), maxArticleId) ||
      input.end <= input.start) throw invalid();
  return {...input};
}
