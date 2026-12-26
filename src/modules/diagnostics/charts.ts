import { Value } from '@sinclair/typebox/value';
import { DiagnosticChart } from '../../contracts/investigation.js';
import { redact } from './log-text.js';

export type ChartSink = (chart: DiagnosticChart) => void;

export function addChart(charts: DiagnosticChart[], chart: DiagnosticChart) {
  if (!Value.Check(DiagnosticChart, chart)) return;
  const index = charts.findIndex(item => item.title === chart.title && item.context === chart.context);
  if (index >= 0) charts[index] = chart;
  else if (charts.length < 2) charts.push(chart);
}

export function eventChart(material: number, result: string): DiagnosticChart | undefined {
  try {
    // Harness resolves references against the original rows. Never plot numbers
    // from the model's prose or its unverified metric labels.
    const { evidence } = JSON.parse(result) as {
      evidence: { location: string; durationMs?: number; timestampMs?: number }[];
    };
    if (!Array.isArray(evidence) || evidence.length > 12) return;
    const points = evidence.filter(row => Number.isSafeInteger(row.durationMs) && row.durationMs! >= 0)
      .sort((a, b) => (a.timestampMs ?? 0) - (b.timestampMs ?? 0))
      .map(row => ({ label: redact(row.location), value: row.durationMs! }));
    if (points.length < 2) return;
    return {
      kind: 'bar', title: '事件耗时', unit: 'ms', points,
      context: '附件 ' + material + ' · 引用的 ' + points.length + ' 条记录 · 逐条耗时',
    };
  } catch {
    return;
  }
}
