/** A query is composed of normalized tokens, never client-supplied match syntax. */
export interface WorldLexicalPlan {
  readonly terms: readonly string[];
  readonly platforms: readonly string[];
  readonly publishedFromMs?: number;
  readonly publishedBeforeMs?: number;
}

export interface WorldHit {
  chunkId: number;
  weight: number;
  rank: number;
}

export interface WorldRecallPort {
  search(plan: WorldLexicalPlan, window: number, signal: AbortSignal): Promise<{
    hits: WorldHit[];
    hasMore: boolean;
  }>;
}

export const worldRecallLimits = { first: 40, max: 80, terms: 24 } as const;
export const worldToken = /^[\p{L}\p{N}][\p{L}\p{M}\p{N}]*$/u;
