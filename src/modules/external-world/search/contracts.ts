import { Type, type Static } from '@sinclair/typebox';
import type { Platform } from '../../collection-config/plan.js';
import { platforms } from '../../collection-config/plan.js';
import type { WorldCitation } from '../read.js';
import type { PartInfo } from '../material.js';

const ms = Type.Integer({minimum: 0, maximum: Number.MAX_SAFE_INTEGER});
export const worldSearchBody = Type.Object({
  query: Type.String({minLength: 1, maxLength: 512}),
  mode: Type.Optional(Type.Literal('keyword')),
  strategy: Type.Optional(Type.Union([Type.Literal('direct'),Type.Literal('sag2')])),
  platforms: Type.Optional(Type.Array(Type.Union(platforms.map(platform => Type.Literal(platform))), {minItems: 1, maxItems: platforms.length, uniqueItems: true})),
  publishedFromMs: Type.Optional(ms),
  publishedBeforeMs: Type.Optional(ms),
  limit: Type.Optional(Type.Integer({minimum: 1, maximum: 10})),
}, {additionalProperties: false});

export const worldCitationBody = Type.Object({
  articleId: Type.String({pattern: '^[1-9][0-9]{0,15}$'}),
  part: Type.Union([Type.Literal('body'), Type.Literal('subtitle'), Type.Literal('transcript')]),
  start: Type.Integer({minimum: 0, maximum: 2_000_000}),
  end: Type.Integer({minimum: 1, maximum: 2_000_000}),
  hash: Type.String({pattern: '^[0-9a-f]{64}$'}),
}, {additionalProperties: false});

export type WorldSearchInput = Static<typeof worldSearchBody>;

/** Supplied only by the trusted application or a connection verifier, never by the wire body. */
export interface WorldPrincipal {
  readonly workload: string;
  readonly platforms: readonly Platform[];
  /** Explicit grant to send this workload's query and public evidence to the configured model. */
  readonly allowJev?: boolean;
}

export interface WorldEvidence {
  rank: number;
  text: string;
  origin: PartInfo['origin'];
  citation: WorldCitation;
  firstHop: 0 | 1 | 2;
  evidenceScore?: number;
}

export interface WorldSearchItem {
  articleId: string;
  platform: Platform;
  title: string;
  sourceUrl: string;
  publishedMs: number | null;
  evidence: WorldEvidence[];
}

export interface WorldSearchResult {
  requestedStrategy: 'direct' | 'sag2';
  executedStrategy: 'direct' | 'sag2';
  status: 'ok' | 'empty' | 'partial' | 'degraded';
  stopReason: 'direct' | 'no_hits' | 'window_limit' | 'index_changed' |
    'reranked' | 'disabled' | 'budget' | 'model_unavailable' | 'stats_unavailable' |
    'no_seed' | 'no_term' | 'no_new_hit' | 'hop_limit';
  scoringRounds: 0 | 1 | 2 | 3;
  expansionRounds: 0 | 1 | 2;
  items: WorldSearchItem[];
}
