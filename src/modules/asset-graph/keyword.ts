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
