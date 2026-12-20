import { evidenceSnippets, type SemanticItem } from './matcher.js';

const segmenter = new Intl.Segmenter(undefined, { granularity: 'word' });

function words(text: string): string[] {
  const terms = new Set<string>();
  const add = (term: string) => {
    const length = Array.from(term).length;
    if (length >= 2 && length <= 32 && /\p{L}/u.test(term)) terms.add(term);
  };
  let adjacentHan = '';
  for (const part of segmenter.segment(text.toLowerCase())) {
    if (!part.isWordLike) {
      add(adjacentHan);
      adjacentHan = '';
      continue;
    }
    // Only submit letters, marks and numbers to the full-text query parser.
    for (const term of part.segment.match(/[\p{L}\p{M}\p{N}]+/gu) ?? []) {
      if (/^\p{Script=Han}$/u.test(term)) {
        adjacentHan += term;
        continue;
      }
      if (adjacentHan) {
        add(adjacentHan);
        if (/^\p{Script=Han}+$/u.test(term)) add(adjacentHan + term);
        adjacentHan = '';
      }
      add(term);
    }
  }
  add(adjacentHan);
  return [...terms];
}

export function graphKeywordTerms(items: SemanticItem[]): string[] {
  // Distribute the fixed query budget across all available excerpts.
  const snippets = items.flatMap(item => evidenceSnippets(item).map(evidence => ({evidence, text: item.text.toLowerCase()})));
  const perExcerpt = Math.min(8, Math.floor(24 / Math.max(1, snippets.length)));
  return [...new Set(snippets.flatMap(({evidence, text}) => {
    const terms = words(evidence);
    // Prioritize original words also retained by the abstracted expression.
    terms.sort((a, b) => Number(text.includes(b)) - Number(text.includes(a)));
    return terms.slice(0, perExcerpt);
  }))];
}

export function refineVectorPairEvidence(sourceItem: SemanticItem, targetItem: SemanticItem, queryTerms: string[]) {
  if (queryTerms.length < 2 || (!sourceItem.extraEvidence?.length && !targetItem.extraEvidence?.length)) return;
  const query = [...new Set(queryTerms)];
  const withTerms = (item: SemanticItem) => evidenceSnippets(item).map(evidence => ({
    evidence, terms: new Set(words(evidence)),
  }));
  const sources = withTerms(sourceItem);
  const targets = withTerms(targetItem);
  const sharedTerms = (left: Set<string>, right: Set<string>) => query.filter(term => left.has(term) && right.has(term));
  const primaryTerms = sharedTerms(sources[0]!.terms, targets[0]!.terms);
  let best: {source: string; excerpt: string} | undefined;
  let bestCount = 0;
  let bestPrimaryCount = 0;
  for (const [from, left] of sources.entries()) {
    for (const [to, right] of targets.entries()) {
      const shared = sharedTerms(left.terms, right.terms);
      // A replacement must retain every primary match and add a distinct word.
      if (shared.length < 2 || shared.length <= primaryTerms.length
        || primaryTerms.some(term => !shared.includes(term))) continue;
      const primaryCount = Number(from === 0) + Number(to === 0);
      if (shared.length < bestCount || (shared.length === bestCount && primaryCount <= bestPrimaryCount)) continue;
      best = {source: left.evidence, excerpt: right.evidence};
      bestCount = shared.length;
      bestPrimaryCount = primaryCount;
    }
  }
  return best;
}

export function keywordPairEvidence(items: SemanticItem[], targetItems: SemanticItem[], queryTerms: string[]) {
  let best: { source: string; excerpt: string } | undefined;
  let bestScore = 0;
  for (const from of items.flatMap(evidenceSnippets)) {
    for (const to of targetItems.flatMap(evidenceSnippets)) {
      const score = queryTerms.filter(term =>
        from.toLowerCase().includes(term) && to.toLowerCase().includes(term)).length;
      if (score <= bestScore) continue;
      best = {source: from, excerpt: to};
      bestScore = score;
    }
  }
  return best;
}
