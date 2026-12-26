import type { ReadCall } from './agent-protocol.js';
import type { LogRow, LogSummary } from './archive.js';
import type { CaseMaterial, DiagnosticService } from './service.js';
import type { HarnessComposer } from './remote.js';
import { redact } from './log-text.js';
import { eventChart, type ChartSink } from './charts.js';

type Analysis = Extract<ReadCall, { tool: 'analyzeEvidence' }>['args'];

function events(summary: LogSummary, signal: AbortSignal) {
  const rows = [];
  for (const chunk of summary.chunks) {
    signal.throwIfAborted();
    for (const line of chunk.toString().trimEnd().split('\n')) {
      const [location, time, text, count, , event] = JSON.parse(line) as LogRow;
      rows.push({
        ref: rows.length + 1, location, time, count,
        ...(event && Object.keys(event).length ? event : { message: text }),
      });
    }
  }
  return rows;
}

export async function analyzeEvidence(
  args: Analysis, material: CaseMaterial, business: DiagnosticService['business'],
  compute: HarnessComposer['evidence'], signal: AbortSignal, onChart?: ChartSink,
) {
  const { summary, registered } = material;
  const label = '附件 ' + args.material + ' ';
  let scope: string;
  let rows: object[];
  if (args.dataset === 'tasks') {
    if (!registered || !business.metadata) return '没有已核对的登记账号或可读任务记录，无法计算。';
    const tasks = await business.metadata(registered.userId, summary.from, summary.to, 'tasks', signal);
    rows = tasks.map((task, index) => ({
      ref: index + 1, location: '任务样本 ' + (index + 1), timestampMs: task.at.getTime(),
      type: redact(task.kind), result: redact(task.state), errorCode: redact(task.errorCode ?? ''),
    }));
    scope = '同账号同日任务样本，最多 25 条，未按追踪号关联，不能推断全量。';
  } else {
    if (summary.count > 1000) return label + '超过 1000 行计算上限，请用 searchFile 全文检索。';
    rows = events(summary, signal);
    scope = summary.dropped || rows.length !== summary.count
      ? '日志有缺失，结果仅覆盖可读记录。'
      : '覆盖附件全部可读事件。';
  }
  if (!rows.length) return label + '没有可计算的记录。';
  const payload = { code: args.code, rows };
  if (Buffer.byteLength(JSON.stringify(payload)) > 384 * 1024)
    return label + '超过计算容量，请用 searchFile 全文检索。';
  const result = await compute(payload, signal);
  if (onChart && result.startsWith('{"metrics":')) {
    const durations = args.dataset === 'events' && eventChart(args.material, result);
    if (durations) onChart(durations);
    const counts = new Map<string, number>();
    for (const row of rows) {
      if (!('errorCode' in row) || typeof row.errorCode !== 'string' || !row.errorCode) continue;
      counts.set(row.errorCode, (counts.get(row.errorCode) ?? 0) + 1);
    }
    if (counts.size > 1) {
      const points = [...counts].sort((a,b) => b[1] - a[1]).slice(0, 8).map(([label, value]) => ({ label, value }));
      onChart({
        kind: 'bar', title: '错误码分布', unit: '条', points,
        context: label + (args.dataset === 'tasks' ? '同日任务样本' : '可读事件') + ' · 按记录计数 · 前 ' + points.length + ' 组',
      });
    }
  }
  const count = args.dataset === 'events'
    ? rows.length + ' 条事件。location 是原始文件行号，包含表头及空行。'
    : rows.length + ' 条任务记录。';
  return label + count + scope + '\n' + result;
}
