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

/** Only generated, normalized one-to-three-token expressions may be used as bridges. */
export interface WorldExpansionPort {
  countBody(term: string | undefined, signal: AbortSignal): Promise<number>;
  follow(plan: WorldLexicalPlan, required: string, peers: readonly string[], window: number,
    signal: AbortSignal): ReturnType<WorldRecallPort['search']>;
}

export const worldRecallLimits = { first: 40, max: 80, terms: 24 } as const;
export const worldToken = /^[\p{L}\p{N}][\p{L}\p{M}\p{N}]*$/u;
