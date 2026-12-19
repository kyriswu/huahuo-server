import { hash } from 'node:crypto';

const wordSegmenter = new Intl.Segmenter('und', { granularity: 'word' });

// Prefer existing fragments that form complete words, then fill the remaining
// index budget using the same deterministic hash order.
export function evidenceFragments(evidence: string): string[] {
  const fragments = new Set<string>();
  const normalized = evidence.normalize('NFKC').toLowerCase();
  let previousWord = '';
  for (const match of normalized.matchAll(
    /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+|[\p{L}\p{N}]+/gu,
  )) {
    const token = match[0];
    if (/^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(token)) {
      const chars = Array.from(token);
      for (let i = 1; i < chars.length; i++) fragments.add(chars[i - 1]! + chars[i]!);
      previousWord = '';
      continue;
    }
    if (token.length >= 3 && token.length <= 48) {
      fragments.add(token);
      const phrase = previousWord + ' ' + token;
      if (previousWord && phrase.length <= 48) fragments.add(phrase);
      previousWord = token;
    } else previousWord = '';
  }
  const words = new Set(Array.from(wordSegmenter.segment(normalized))
    .filter(segment => segment.isWordLike).map(segment => segment.segment));
  return [...fragments].map(value => ({value, wholeWord: words.has(value), order: hash('sha256', value)}))
    .sort((a, b) => Number(b.wholeWord) - Number(a.wholeWord) || a.order.localeCompare(b.order))
    .slice(0, 48).map(row => row.value);
}
