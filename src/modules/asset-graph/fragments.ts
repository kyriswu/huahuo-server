import { hash } from 'node:crypto';

// Stable sampling keeps repeated fragments comparable across assets and bounds
// the index footprint. No dictionaries or inferred concepts are required.
export function evidenceFragments(evidence: string): string[] {
  const fragments = new Set<string>();
  let previousWord = '';
  for (const match of evidence.normalize('NFKC').toLowerCase().matchAll(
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
  return [...fragments].map(value => ({value, order: hash('sha256', value)}))
    .sort((a, b) => a.order.localeCompare(b.order)).slice(0, 48).map(row => row.value);
}
