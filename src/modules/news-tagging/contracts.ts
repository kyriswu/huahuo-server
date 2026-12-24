/** Pure application boundary. No client, SQL, queue or provider types cross it. */
export interface Tag {
  readonly id: string;
  readonly parentId?: string;
  readonly path: readonly [string, string, string];
}
export interface Article {
  readonly title: string;
  readonly text: string;
  readonly topics: readonly string[];
  readonly sourceTagIds: readonly string[];
}
export interface Score { readonly tagId: string; readonly score: number }
export interface Decision {
  readonly scores: readonly Score[];
  readonly selected: readonly string[];
  readonly insufficient?: boolean;
}
export interface ArticleTagger {
  readonly version: string;
  classify(article: Article, catalog: readonly Tag[], signal: AbortSignal): Promise<Decision>;
}

export interface Candidate extends Tag {
  readonly fromSource: boolean;
  readonly offset?: number;
}
export type Recall = (article: Article, catalog: readonly Tag[]) => readonly Candidate[];
export type Judge = (article: Article, candidates: readonly Candidate[], signal: AbortSignal) => Promise<readonly Score[]>;
export type Select = (candidates: readonly Candidate[], scores: readonly Score[]) => readonly string[];
export interface Stages {
  recall: Recall;
  judge: Judge;
  select: Select;
}

/** Copy only allowed fields before persisting even if a replacement returns extra data. */
export function validateDecision(result: Decision, catalog: readonly Tag[]): Decision {
  const allowed = new Set(catalog.map(t => t.id));
  const scored = new Set<string>();
  const scores = result.scores.map(({tagId, score}) => {
    if (!allowed.has(tagId) || scored.has(tagId) || !Number.isFinite(score) || score < 0 || score > 1)
      throw new Error('TAGGING_INVALID_SCORE');
    scored.add(tagId);
    return {tagId, score};
  });
  const selected = [...result.selected];
  if (new Set(selected).size !== selected.length || selected.some(id => !scored.has(id)) ||
      (result.insufficient && scores.length)) throw new Error('TAGGING_INVALID_RESULT');
  return {scores, selected, insufficient: result.insufficient === true};
}
