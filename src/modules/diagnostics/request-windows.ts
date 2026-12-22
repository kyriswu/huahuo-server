import type { ReadCall, StepRecord } from './agent-protocol.js';

// A screenshot can identify an HTTP operation without identifying an account. Only schedule
// aggregate reads for routes found in source AND discussed in this answer.
export function requestWindows(steps: StepRecord[], draft: string): { calls: ReadCall[]; note: string } | undefined {
  if (steps.some((step) => step.tool === 'searchRequests')) return;
  const files = steps
    .filter((step) => step.tool === 'searchFile')
    .map((step) => step.result.replace(/[–—]/g, '-'))
    .join('\n');
  const dates = new Set([...files.matchAll(/\b(20\d\d)-(\d\d)-(\d\d)\b/g)].map((match) => match[0]));
  if (dates.size !== 1) return;
  const date = [...dates][0]!;
  const code = steps
    .filter((step) => step.tool === 'searchCode' || step.tool === 'readCode')
    .map((step) => step.result)
    .join('\n');
  const pathPattern = /\/api\/v1\/[A-Za-z0-9_:/.-]+/g;
  const routes = new Set(code.match(pathPattern));
  const targets = [...new Set(draft.match(pathPattern))].filter((path) => routes.has(path));
  if (!targets.length) {
    // A final answer may name the operation in prose. Reuse only endpoint declarations
    // adjacent to the exact server line the investigator opened, never unrelated search hits.
    for (const step of steps.filter((s) => s.tool === 'readCode')) {
      let anchor: { repo?: string; line?: number };
      try {
        anchor = JSON.parse(step.input);
      } catch {
        continue;
      }
      if (anchor.repo !== 'server' || !Number.isInteger(anchor.line)) continue;
      for (const row of step.result.split('\n')) {
        const line = /^(\d+)\s/.exec(row);
        if (
          !line ||
          Math.abs(Number(line[1]) - anchor.line!) > 3 ||
          !/(?:\.get|\.post|\.put|\.patch|\.delete|url\s*:)/i.test(row)
        )
          continue;
        for (const route of row.match(pathPattern) ?? []) if (!targets.includes(route)) targets.push(route);
      }
    }
  }
  if (!targets.length) return;
  // Only use times associated with an observed status, not unrelated navigation timestamps.
  const times = [...files.matchAll(/\b([01]?\d|2[0-3])[:：]([0-5]\d)(?::[0-5]\d)?\b/g)];
  const observations = new Map<string, { at: string; status: number }>();
  for (const [i, time] of times.entries()) {
    const segment = files.slice(time.index!, Math.min(times[i + 1]?.index ?? files.length, time.index! + 220));
    const status = /(?:HTTP(?:\s*状态码)?[\s:*：（(]*(\d{3})\b|\b([45]\d\d)[\s(*]+[A-Z][A-Z_]{2,})/i.exec(segment);
    const n = Number(status?.[1] ?? status?.[2]);
    if (n < 400 || n > 599 || !Number.isInteger(n) || !draft.includes(String(n))) continue;
    const at = date + 'T' + time[1]!.padStart(2, '0') + ':' + time[2] + ':00';
    observations.set(at + '/' + n, { at, status: n });
  }
  if (!observations.size) return;
  const explicit = /\b(?:UTC|GMT)\s*([+-](?:0\d|1[0-4]):[0-5]\d)\b/i.exec(files)?.[1];
  const zones = explicit ? [explicit] : ['+08:00', 'Z'];
  const calls: ReadCall[] = [];
  const observed = [...observations.values()];
  for (const event of [observed[0]!, ...(observed.length > 1 ? [observed.at(-1)!] : [])]) {
    for (const at of zones)
      for (const route of targets.slice(0, 2)) {
        if (calls.length < 4)
          calls.push({ tool: 'searchRequests', args: { route, status: event.status, at: event.at + at } });
      }
  }
  return {
    calls,
    note: explicit
      ? '依据附件中的时区核查同类请求总数，不能识别具体账号。'
      : '附件没有注明这些时刻的时区。UTC+8 和 UTC 是两种试查时间；结果仅为所查窗口内全部测试账号的同类请求总数，不能识别某次个人请求。',
  };
}
