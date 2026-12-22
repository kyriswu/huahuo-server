// Limits count Unicode code points, positions are UTF-16 offsets into the unmodified source.
export function advance(text: string, start: number, end: number, count: number) {
  let at = start;
  while (at < end && count-- > 0) at += text.codePointAt(at)! > 0xffff ? 2 : 1;
  return at;
}

export function rewind(text: string, start: number, lower: number, count: number) {
  let at = start;
  while (at > lower && count-- > 0) {
    at--;
    if (at > lower && /[\uDC00-\uDFFF]/u.test(text[at]!)) at--;
  }
  return at;
}

/** All cuts use source positions. Even whitespace-only spans survive reconstruction. */
export function naturalCut(text: string, cursor: number, limit: number, end: number): number {
  if (limit >= end) return end;
  const window = text.slice(cursor, limit);
  const paragraph = [...window.matchAll(/\r?\n[ \t]*\r?\n+/gu)].at(-1);
  if (paragraph) return cursor + paragraph.index + paragraph[0].length;
  const sentence = [...window.matchAll(/[。！？；]|[.!?;](?=\s|$)|\r?\n/gu)].at(-1);
  return sentence ? cursor + sentence.index + sentence[0].length : limit;
}
