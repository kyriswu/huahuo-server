import type { ArticleTagger, Candidate, Select, Stages } from './contracts.js';
import { validateDecision } from './contracts.js';
import { createRecall } from './recall.js';

export function createSelector(threshold = 0.95, maxExtraTags = 2): Select {
  if (!(threshold >= 0 && threshold <= 1) || !Number.isSafeInteger(maxExtraTags) || maxExtraTags < 0)
    throw new Error('TAGGING_INVALID_POLICY');
  return (candidates, scores) => {
    const byId = new Map(scores.map(s => [s.tagId, s.score]));
    const passing = candidates.filter(c => byId.get(c.id)! >= threshold)
      .sort((a,b) => byId.get(b.id)! - byId.get(a.id)! || a.id.localeCompare(b.id));
    // Same-name leaves in different branches are separate decisions.
    const covered = (c: Candidate) => passing.some(t =>
      t.path[2] !== c.path[2] && t.path[2].includes(c.path[2]));
    const source = passing.find(t => t.fromSource && !covered(t));
    const extra = passing.filter(t => t !== source && !covered(t));
    return [...(source ? [source] : []), ...extra.slice(0, maxExtraTags)].map(t => t.id);
  };
}

export function createClassifier(version: string, stages: Pick<Stages, 'judge'> & Partial<Stages>): ArticleTagger {
  const {recall = createRecall(), judge, select = createSelector()} = stages;
  return {
    version,
    async classify(article, catalog, signal) {
      signal.throwIfAborted();
      // A closing # can be immediately followed by the article. Never eat the rest of that line.
      const text = article.text.replace(/#[^#\n]{1,100}\[话题\]#|#[^#\s]{1,50}#|#[\p{L}\p{N}_-]{1,50}(?=\s|$)/gu, ' ');
      if (!/[\p{L}\p{N}]/u.test(text)) return {scores: [], selected: [], insufficient: true};
      const candidates = recall(article, catalog);
      if (!candidates.length) return {scores: [], selected: []};
      const ids = new Map(catalog.map(t => [t.id, t.path]));
      if (new Set(candidates.map(c => c.id)).size !== candidates.length ||
          candidates.some(t => !ids.has(t.id) || ids.get(t.id)!.some((name,i) => name !== t.path[i])))
        throw new Error('TAGGING_INVALID_CANDIDATES');
      const scores = await judge(article, candidates, signal);
      if (scores.length !== candidates.length) throw new Error('TAGGING_INCOMPLETE');
      validateDecision({scores, selected: []}, candidates);
      return validateDecision({scores, selected: select(candidates, scores)}, candidates);
    },
  };
}
