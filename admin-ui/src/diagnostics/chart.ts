import type { DiagnosticChart } from '../../../src/contracts/investigation';

const font = '"PingFang SC", "Microsoft YaHei", sans-serif';
const ink = '#182031';
const muted = '#596374';
const accent = '#8a4b2a';
const divider = '#e6e9ee';

export function chartCaption(chart: DiagnosticChart) {
  if (chart.kind !== 'line') return chart.context;
  const start = chart.points[0]!.label;
  const end = chart.points.at(-1)!.label;
  const time = (value: string) => value.slice(0, 19).replace('T', ' ');
  return chart.context + ' · ' + time(start) + ' 至 ' +
    (start.slice(0, 10) === end.slice(0, 10) ? end.slice(11, 19) : time(end)) + ' UTC';
}

export function chartHeight(chart: DiagnosticChart) {
  return chart.kind === 'line' ? 168 : chart.points.length * 24 + 4;
}

function textWithin(ctx: CanvasRenderingContext2D, text: string, width: number) {
  if (ctx.measureText(text).width <= width) return text;
  let clipped = text;
  while (clipped.length && ctx.measureText(clipped + '…').width > width) clipped = clipped.slice(0, -1);
  return clipped + '…';
}

export function drawChart(ctx: CanvasRenderingContext2D, chart: DiagnosticChart, width: number) {
  ctx.save();
  ctx.font = '12px ' + font;
  ctx.textBaseline = 'middle';
  const peak = Math.max(...chart.points.map(point => point.value));
  const maximum = peak || 1;
  if (chart.kind === 'bar') {
    const labelWidth = Math.min(width * 0.4, Math.max(...chart.points.map(p => ctx.measureText(p.label).width)));
    const values = chart.points.map(p => (String(p.value).length > 9 ? p.value.toExponential(3) : p.value) + ' ' + chart.unit);
    const valueWidth = Math.max(...values.map(value => ctx.measureText(value).width));
    const barWidth = Math.max(1, width - labelWidth - valueWidth - 24);
    chart.points.forEach((point, index) => {
      const y = 13 + index * 24;
      ctx.textAlign = 'left';
      ctx.fillStyle = muted;
      ctx.fillText(textWithin(ctx, point.label, labelWidth), 0, y);
      ctx.fillStyle = '#f1eeeb';
      ctx.fillRect(labelWidth + 12, y - 4, barWidth, 8);
      ctx.fillStyle = accent;
      ctx.fillRect(labelWidth + 12, y - 4, barWidth * (point.value / maximum), 8);
      ctx.fillStyle = ink;
      ctx.textAlign = 'right';
      ctx.fillText(values[index]!, width, y);
    });
  } else {
    const left = Math.ceil(ctx.measureText(String(Number(maximum.toPrecision(3)))).width) + 12;
    const top = 12, bottom = 132;
    const points = chart.points;
    const first = Date.parse(points[0]!.label);
    const last = Date.parse(points.at(-1)!.label);
    const x = (index: number) => left + (width - left - 4) * (last > first
      ? (Date.parse(points[index]!.label) - first) / (last - first) : index / (points.length - 1));
    const y = (value: number) => bottom - (bottom - top) * value / maximum;
    ctx.fillStyle = muted;
    ctx.textAlign = 'right';
    for (const tick of [0, maximum / 2, maximum]) {
      ctx.fillText(String(Number(tick.toPrecision(3))), left - 9, y(tick));
      ctx.fillStyle = divider;
      ctx.fillRect(left, y(tick), width - left, 1);
      ctx.fillStyle = muted;
    }
    ctx.beginPath();
    points.forEach((point, i) => ctx.lineTo(x(i), y(point.value)));
    ctx.lineWidth = 2;
    ctx.lineJoin = 'round';
    ctx.strokeStyle = accent;
    ctx.stroke();
    const peakIndex = points.findIndex(point => point.value === peak);
    ctx.fillStyle = accent;
    ctx.beginPath();
    ctx.arc(x(peakIndex), y(peak), 3.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = muted;
    ctx.textAlign = 'left';
    ctx.fillText(points[0]!.label.slice(11, 19), left, 151);
    ctx.textAlign = 'right';
    ctx.fillText(points.at(-1)!.label.slice(11, 19), width, 151);
    if (width > 310) {
      ctx.textAlign = 'center';
      ctx.fillText('UTC', (left + width) / 2, 151);
    }
  }
  ctx.restore();
}
