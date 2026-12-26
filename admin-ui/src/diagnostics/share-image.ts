import type { DiagnosticChart } from '../../../src/contracts/investigation';
import { chartCaption, chartHeight, drawChart } from './chart';

const width = 690;
const padding = 34;
const contentWidth = width - 2 * padding;
const font = '"PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif';

function wrap(ctx: CanvasRenderingContext2D, text: string, maxWidth: number) {
  const lines: string[] = [];
  for (const paragraph of text.split('\n')) {
    let line = '';
    for (const ch of Array.from(paragraph)) {
      if (line && ctx.measureText(line + ch).width > maxWidth) {
        lines.push(line);
        line = ch;
      } else line += ch;
    }
    lines.push(line);
  }
  return lines;
}

function plain(text: string) {
  return text.replace(/\*\*([^*]+)\*\*/g, '$1').replace(/`([^`]+)`/g, '$1').replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '$1 ($2)').trim();
}

export async function diagnosticShareImage(answer: string, flow: string[] = [], charts: DiagnosticChart[] = []) {
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  if (!ctx) throw Error('CANVAS_UNAVAILABLE');
  ctx.font = '24px ' + font;
  const text = plain(answer).split('\n')
    .filter(line => !/^\s*\|?[\s:|-]+\|\s*$/.test(line))
    .map(line => line.trim().startsWith('|') ? line.trim().slice(1, -1).split('|').map(cell => cell.trim()).join('   ·   ') : line)
    .join('\n');
  const lines = wrap(ctx, text, contentWidth);
  ctx.font = '22px ' + font;
  const boxes = flow.map(step => wrap(ctx, plain(step), contentWidth - 40));
  const lineHeight = 36;
  const boxHeights = boxes.map(box => 24 + box.length * 32);
  const bodyTop = 120;
  const flowHeight = boxHeights.reduce((a,b)=>a+b,0)+Math.max(0,boxes.length-1)*28;
  ctx.font = '20px ' + font;
  const plots = charts.map(chart => ({
    chart, caption: wrap(ctx, chartCaption(chart), contentWidth),
    title: wrap(ctx, chart.title, contentWidth),
  }));
  const plotHeight = plots.reduce((sum, plot) =>
    sum + 44 + (plot.title.length + plot.caption.length) * 30 + chartHeight(plot.chart) * 1.4, 0);
  const height = bodyTop + lines.length * lineHeight + plotHeight + (boxes.length ? 34 + flowHeight : 0) + padding;
  const scale = Math.min(2, 12000 / height, Math.sqrt(12_000_000 / (width * height)));
  canvas.width = Math.ceil(width * scale);
  canvas.height = Math.ceil(height * scale);
  ctx.scale(scale, scale);
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = '#8a4b2a';
  ctx.fillRect(0, 0, width, 7);
  ctx.font = '600 30px ' + font;
  ctx.fillStyle = '#19202b';
  ctx.fillText('花火排障结果', padding, 57);
  ctx.font = '20px ' + font;
  ctx.fillStyle = '#68707d';
  ctx.fillText('测试环境', padding, 88);
  ctx.font = '24px ' + font;
  ctx.fillStyle = '#202632';
  let top = bodyTop;
  for (const line of lines) {
    ctx.fillText(line, padding, top + 25);
    top += lineHeight;
  }
  for (const {chart, title, caption} of plots) {
    top += 26;
    ctx.font = '600 22px ' + font;
    ctx.fillStyle = '#19202b';
    for (const line of title) {
      ctx.fillText(line, padding, top + 22);
      top += 30;
    }
    ctx.fillStyle = '#596374';
    ctx.font = '20px ' + font;
    for (const line of caption) {
      ctx.fillText(line, padding, top + 20);
      top += 30;
    }
    top += 18;
    ctx.save();
    ctx.translate(padding, top);
    ctx.scale(1.4, 1.4);
    drawChart(ctx, chart, contentWidth / 1.4);
    ctx.restore();
    top += chartHeight(chart) * 1.4;
  }
  if (boxes.length) {
    top += 34;
    for (const [index, box] of boxes.entries()) {
      const h = boxHeights[index]!;
      ctx.fillStyle = '#fbf1ea';
      ctx.strokeStyle = '#e9d8cb';
      ctx.beginPath();
      ctx.roundRect(padding, top, contentWidth, h, 12);
      ctx.fill();
      ctx.stroke();
      ctx.font = '22px ' + font;
      ctx.fillStyle = '#513722';
      box.forEach((line,i)=>ctx.fillText(line,padding+20,top+32+i*32));
      top += h;
      if (index < boxes.length - 1) {
        ctx.font = '22px ' + font;
        ctx.fillStyle = '#8a4b2a';
        ctx.textAlign = 'center';
        ctx.fillText('↓', width / 2, top + 22);
        ctx.textAlign = 'start';
        top += 28;
      }
    }
  }
  const blob = await new Promise<Blob|null>(done=>canvas.toBlob(done,'image/png'));
  if (!blob) throw Error('IMAGE_EXPORT_FAILED');
  return blob;
}

export async function copyDiagnosticShare(answer: string, flow?: string[], charts?: DiagnosticChart[]) {
  const rendered = diagnosticShareImage(answer, flow, charts);
  if (navigator.clipboard?.write && typeof ClipboardItem !== 'undefined') {
    try {
      await navigator.clipboard.write([new ClipboardItem({'image/png':rendered})]);
      return '已复制图示';
    } catch { /* Download the same image when clipboard access is unavailable. */ }
  }
  const blob=await rendered;
  const url=URL.createObjectURL(blob);
  const link=document.createElement('a');
  link.href=url;
  link.download='花火排障结果.png';
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(()=>URL.revokeObjectURL(url),1000);
  return '已下载图示';
}
