import { digest } from '../crypto.js';
import { advance, naturalCut, rewind } from './cuts.js';
import type { SectionRange, TextChunk } from './types.js';

export const textChunkMaxChars = 2_000;
export const textChunkOverlapChars = 50;

/** Overlap counts toward the size limit and never crosses a range boundary. */
export function* splitText(
  text: string,
  ranges: readonly Pick<SectionRange, 'sourceStart' | 'sourceEnd'>[] = [{sourceStart: 0, sourceEnd: text.length}],
): Generator<TextChunk> {
  let ordinal = 0;
  for (const {sourceStart, sourceEnd} of ranges) {
    let cursor = sourceStart;
    while (cursor < sourceEnd) {
      const start = rewind(text, cursor, sourceStart, textChunkOverlapChars);
      const limit = advance(text, start, sourceEnd, textChunkMaxChars);
      const end = naturalCut(text, cursor, limit, sourceEnd);
      const content = text.slice(start, end);
      yield {ordinal: ordinal++, start, end, coreStart: cursor, coreEnd: end, content, contentHash: digest(content)};
      cursor = end;
    }
  }
}
