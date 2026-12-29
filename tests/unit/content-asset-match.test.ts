import { expect, it } from 'vitest';
import { assetListMatch } from '../../src/modules/content-assets/content-asset-match.js';

function content(text: string, word: string) {
  const position = [...text.slice(0, text.indexOf(word))].length + 1;
  return assetListMatch({source:'content', text, position}, word.toLowerCase(), 'marker-id', new Map());
}

it('keeps the matched spelling and UTF-16 offsets after Markdown formatting and whitespace removal', () => {
  const match = content('## 主题\n\n😀  **Ab%_**  和 [链接](https://example.org)', 'Ab%_');
  expect(match).toEqual({source:'content',snippet:'主题 😀 Ab%_ 和 链接',highlights:[{start:6,end:10}]});
});

it.each(['example', ']('])('preserves a literal match in hidden Markdown without revealing the link (%s)', word => {
  const match = content('[链接](https://example.org/?a=1)', word);
  expect(match.snippet).toBe(word);
  expect(match.highlights).toEqual([{start:0,end:word.length}]);
});

it('keeps a full 100-character hit even when both ends need truncation', () => {
  const word = '🔥'.repeat(100);
  const match = content('🔥前'.repeat(100) + word + '后😃'.repeat(100), word);
  const {start,end} = match.highlights[0]!;
  expect([...match.snippet]).toHaveLength(120);
  expect(match.snippet.slice(start,end)).toBe(word);
  expect(match.snippet).toMatch(/^….*…$/u);
  expect(match.snippet).not.toMatch(/[\uD800-\uDFFF]/u);
});

it.each([59, 60, 80])('bounds highlights after lowercasing expands a query of length %i', count => {
  const word = 'İ'.repeat(count).toLowerCase();
  const match = content('前文'.repeat(100) + word, word);
  const {start,end} = match.highlights[0]!;
  expect([...match.snippet].length).toBeLessThanOrEqual(120);
  expect(match.snippet.slice(start,end)).toBe(word.slice(0,120));
});

it('merges adjacent index tokens while keeping separate terms distinct', () => {
  const marker = 'marker-id';
  const passage = ['😀 ', '活', '', '动', '期间的', '复盘', '。'].join(marker);
  const match = assetListMatch({documentId:'file'}, '活动 复盘', marker, new Map([['file',passage]]));
  expect(match).toEqual({source:'content',snippet:'😀 活动期间的复盘。',highlights:[{start:3,end:5},{start:8,end:10}]});
});
