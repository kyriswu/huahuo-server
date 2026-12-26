import { RecursiveCharacterTextSplitter } from '@langchain/textsplitters';

export const CHUNK_RULE_VERSION = 'langchain-recursive-1.0.2-v1';
export interface ChunkRules {
  version: typeof CHUNK_RULE_VERSION;
  maxChars: number;
  overlapChars: number;
  /** Reserve space before splitting, even when a core fills its entire budget. */
  reserveOverlap?: boolean;
}

/** Original JavaScript string coordinates. Only core ranges participate in reconstruction. */
export interface SourceSpan {
  start: number;
  end: number;
  coreStart: number;
  coreEnd: number;
}

const sentenceSeparators = ['。','！','？','；','，','、','. ','! ','? ','; ',', '];
const separators = ['\r\n\r\n','\n\n','\r\n','\n','\r',...sentenceSeparators,' ',''];
// Bound library allocations for a single large, unstructured extraction (up to 16 MiB).
const chunksPerWindow = 64;

export function characterCount(text: string): number {
  let count = 0;
  for (let at = 0; at < text.length; count++) at += text.codePointAt(at)! > 0xffff ? 2 : 1;
  return count;
}

export function advanceCodePoints(text: string, start: number, end: number, count: number): number {
  while (start < end && count-- > 0) start += text.codePointAt(start)! > 0xffff ? 2 : 1;
  return start;
}

export function rewindCodePoints(text: string, end: number, start: number, count: number): number {
  while (end > start && count-- > 0) {
    end--;
    if (end > start && /[\uDC00-\uDFFF]/u.test(text[end]!)) end--;
  }
  return end;
}

// Keep the library's recursion and merging. The terminal separator in 1.0.2
// otherwise operates on UTF-16 code units. Sentence marks belong to the sentence
// they terminate, including Chinese sentences without a following space.
class SourceTextSplitter extends RecursiveCharacterTextSplitter {
  protected override splitOnSeparator(text: string, separator: string): string[] {
    if (separator === '') return Array.from(text);
    if (sentenceSeparators.includes(separator)) {
      const escaped = separator.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
      return text.split(new RegExp('(?<='+escaped+')', 'u')).filter(Boolean);
    }
    return super.splitOnSeparator(text, separator);
  }
}

export function validateChunkRules(rules: ChunkRules): void {
  if (rules.version !== CHUNK_RULE_VERSION || !Number.isSafeInteger(rules.maxChars) || rules.maxChars < 1 ||
      !Number.isSafeInteger(rules.overlapChars) || rules.overlapChars < 0 || rules.overlapChars >= rules.maxChars) {
    throw new Error('KB_CHUNK_RULES_INVALID');
  }
}

/**
 * Restore the exact source positions of a library split, including whitespace
 * trimmed by LangChain. Matching is monotonic within one bounded source range.
 * A non-whitespace mismatch aborts publication instead of inventing an offset.
 */
export async function splitSourceSpans(
  source: string, rangeStart: number, rangeEnd: number, rules: ChunkRules, signal?: AbortSignal,
): Promise<SourceSpan[]> {
  validateChunkRules(rules);
  const max = rules.reserveOverlap ? rules.maxChars - rules.overlapChars : rules.maxChars;
  const splitter = new SourceTextSplitter({ chunkSize:max, chunkOverlap:0, keepSeparator:true,
    separators, lengthFunction:characterCount });
  const cores: Array<{start:number;end:number}> = [];
  let cursor = rangeStart;
  function emit(end: number) {
    if (end <= cursor || characterCount(source.slice(cursor,end)) > max) throw new Error('KB_CHUNK_RANGE_INVALID');
    cores.push({start:cursor,end});
    cursor = end;
  }
  function preserveWhitespace(until: number) {
    const previous = cores.at(-1);
    if (previous && characterCount(source.slice(previous.start,until)) <= max) {
      previous.end = until;
      cursor = until;
    }
    while (cursor < until) emit(advanceCodePoints(source,cursor,until,max));
  }
  for (let windowStart = rangeStart; windowStart < rangeEnd;) {
    signal?.throwIfAborted();
    const windowEnd = advanceCodePoints(source,windowStart,rangeEnd,max*chunksPerWindow);
    const window = source.slice(windowStart,windowEnd);
    const pieces = await splitter.splitText(window);
    for (const piece of pieces) {
      signal?.throwIfAborted();
      const at = window.indexOf(piece,cursor-windowStart);
      if (at < 0) throw new Error('KB_CHUNK_RANGE_INVALID');
      const absolute = windowStart+at;
      if (absolute < cursor || source.slice(cursor,absolute).trim()) throw new Error('KB_CHUNK_RANGE_INVALID');
      if (characterCount(source.slice(cursor,absolute)+piece) > max) preserveWhitespace(absolute);
      emit(absolute+piece.length);
    }
    if (source.slice(cursor,windowEnd).trim()) throw new Error('KB_CHUNK_RANGE_INVALID');
    if (cursor < windowEnd) preserveWhitespace(windowEnd);
    windowStart = windowEnd;
  }
  // Reuse the original core boundaries. Overlap never crosses a structural
  // range and only consumes unused capacity in the current chunk.
  return cores.map((core,index)=>{
    if (rules.reserveOverlap) {
      // A short preceding core may need context from earlier cores in the same range.
      const start = rewindCodePoints(source,core.start,rangeStart,rules.overlapChars);
      return {start,end:core.end,coreStart:core.start,coreEnd:core.end};
    }
    const previous = cores[index-1];
    const capacity = max-characterCount(source.slice(core.start,core.end));
    const start = previous ? rewindCodePoints(source,core.start,previous.start,Math.min(capacity,rules.overlapChars)) : core.start;
    return {start,end:core.end,coreStart:core.start,coreEnd:core.end};
  });
}
