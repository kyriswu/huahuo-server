import type { LogRow, LogSummary } from './archive.js';

const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });
const stop = new Set(['分别','是什么','次数','时候','哪些','几点','日志','这个','那个','什么','出现','多少','几次','最后','时间','一下','为什么','有没有','具体','原因','问题','这份']);
export function literalTerms(question: string): string[][] {
  const codes = question.match(/[a-z0-9][a-z0-9_.:-]{2,}/gi) ?? [];
  if (codes.length) return codes.slice(0, 4).map(word => [word]);
  return [...segmenter.segment(question)].filter(s => s.isWordLike && s.segment.length >= 2 && !stop.has(s.segment))
    .slice(0, 4).map(s => [s.segment]);
}
export function needsSearch(summary: LogSummary) { return summary.count > 36 || summary.byteLength > 18_000; }

export async function readEvidence(summary: LogSummary, keywords: string[][], candidateTraces: Set<string>, signal: AbortSignal) {
  const groups = keywords.map(group => group.map(s => s.toLowerCase()));
  const literals = groups.flat();
  const large = needsSearch(summary);
  const stride = Math.max(1, Math.floor((summary.count - 1) / 7));
  const overview = new Map<number, string>(), context = new Map<number, string>();
  const hits: { line: number; text: string; score: number }[] = [];
  const traces = new Set<string>();
  const kinds = new Map<string, { rows: number; count: number; first: string; last: string }>();
  const direct: { trace: string; loc: string; score: number }[] = [];
  let index = 0, matches = 0, occurrences = 0, previous = '', first = '', last = '', previousHit = false;
  for (const chunk of summary.chunks) {
    signal.throwIfAborted();
    for (const encoded of chunk.toString('utf8').trimEnd().split('\n')) {
      const [loc, time, message, count, trace] = JSON.parse(encoded) as LogRow;
      if (trace && candidateTraces.has(trace)) traces.add(trace);
      const lower = message.toLowerCase();
      const content = time.toLowerCase() + ' ' + lower;
      const scores = groups.map(group => group.reduce((longest, term) => content.includes(term) || trace.toLowerCase() === term
        ? Math.max(longest, term.length) : longest, 0));
      const score = scores.reduce((a, b) => a + b, 0);
      if (trace && !direct.some(x => x.trace === trace) && (direct.length < 6 || score > direct[direct.length - 1]!.score)) {
        direct.push({ trace, loc, score }); direct.sort((a,b) => b.score - a.score);
        if (direct.length > 6) direct.pop();
      }
      const match = groups.length > 0 && scores.every(Boolean);
      // Keep the matching portion of a long line even if the literal is near its end.
      const firstTerm = message.length > 1000 ? literals.find(term => lower.includes(term)) : undefined;
      const start = message.length > 1000 && firstTerm ? Math.max(0, lower.indexOf(firstTerm) - 140) : 0;
      const excerpt = (start ? '…' : '') + message.slice(start, start + 1000) + (message.length > start + 1000 ? '…' : '');
      const text = loc + ' ' + time + ' ' + excerpt + (count > 1 ? '（本行合并 ' + count + ' 次）' : '');
      if (large) {
        // Independent of the query language: preserve repeated and unusual
        // event text as well as the evenly spaced timeline. Only strip an
        // initial timestamp, so different codes or results remain distinct.
        const kind = message.replace(/^(?:\d{4}-\d{2}-\d{2}[ T])?\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?\s+/, '');
        let group = kinds.get(kind);
        if (!group && kind.length <= 500 && kinds.size < 128) {
          group = { rows: 0, count: 0, first: text, last: text };
          kinds.set(kind, group);
        }
        if (group) { group.rows++; group.count += count; group.last = text; }
      }
      if (!large || index % stride === 0 || index === summary.count - 1) overview.set(index, text);
      if (match) {
        matches++; occurrences += count;
        first ||= text; last = text;
        if (matches <= 5 && previous) context.set(index - 1, previous);
        if (matches <= 5) context.set(index, text);
      }
      if (previousHit && matches <= 6) context.set(index, text);
      previousHit = match;
      if (large && score && (hits.length < 18 || score > hits[hits.length - 1]!.score)) {
        hits.push({ line: index, text, score });
        hits.sort((a,b) => b.score - a.score || a.line - b.line);
        if (hits.length > 18) hits.pop();
      }
      previous = text;
      index++;
    }
    // Large archives must not block other Admin requests or cancellation.
    if (summary.chunks.length > 8) await new Promise<void>(done => setImmediate(done));
  }
  const facts = ['文件有 ' + summary.parts + ' 个日志分段，' + summary.count + ' 条事件记录。' +
    (summary.dropped ? '文件记录有丢弃项或未读取的非日志项。' : '')];
  facts.push(...summary.metadata.slice(0, 4).map(s => s.slice(0, 1000)));
  if (large && groups.length) {
    facts.push('全文字面检索 ' + JSON.stringify(groups) + '（组内任一词，组间同时匹配）：命中 ' + matches +
      ' 行，按行内记录次数求和 ' + occurrences + '。这是关键词统计，需核对与所问事件的含义。');
  }
  // Every retained text group is counted through EOF, even when its
  // representative rows would otherwise fall outside the excerpt window.
  const summaries = [...kinds.entries()].sort(([a, x], [b, y]) =>
    Number(literals.some(term => b.toLowerCase().includes(term))) - Number(literals.some(term => a.toLowerCase().includes(term))) ||
    x.rows - y.rows);
  for (const [kind, group] of summaries.slice(0, 8)) {
    facts.push('全文相同事件文本「' + kind + '」共 ' + group.rows + ' 行，记录 ' + group.count +
      ' 次。首条 ' + group.first.slice(0, 640) + (group.rows > 1 ? '。末条 ' + group.last.slice(0, 640) : ''));
  }
  const selected = new Set<string>([...(!large ? [] : [first, last, ...hits.map(item => item.text), ...context.values()]), ...overview.values()]);
  let budget = 18_000, shown = 0;
  for (const text of selected) {
    if (!text || text.length > budget || facts.length >= 43) continue;
    facts.push(text); budget -= text.length; shown++;
  }
  if (shown < summary.count) facts.push('以上为部分日志摘录，全文检索已扫描所有 ' + summary.count + ' 行。');
  return { facts, traces, direct };
}
