import { useEffect, useRef, useState } from 'react';
import type { DiagnosticChart, InvestigationSource, ThreadView } from '../../../src/contracts/investigation';
import { chartCaption, chartHeight, drawChart } from './chart';

type Turn = ThreadView['turns'][number];

const toolLabels: Record<string, string> = {
  analyzeEvidence: '证据计算', searchFile: '附件检索', readBusiness: '业务记录',
  searchCode: '代码搜索', readCode: '源码阅读', exploreCode: '调用关系',
  queryMetadata: '业务字段', readServiceLogs: '服务日志', searchRequests: '请求统计',
  readRuntime: '运行监控', onlineSearch: '公开资料搜索', urlFetch: '网页阅读',
};

function Chart({ chart }: { chart: DiagnosticChart }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const height = chartHeight(chart);
  useEffect(() => {
    const element = canvas.current!;
    const ctx = element.getContext('2d');
    if (!ctx) return;
    const observer = new ResizeObserver(([entry]) => {
      const width = entry?.contentRect.width;
      if (!width) return;
      const scale = Math.min(window.devicePixelRatio || 1, 3);
      element.width = Math.ceil(width * scale);
      element.height = Math.ceil(height * scale);
      ctx.scale(scale, scale);
      drawChart(ctx, chart, width);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [chart, height]);
  const peak = Math.max(...chart.points.map(point => point.value));
  const last = chart.points.at(-1)!;
  return (
    <figure className="diagnostics-chart">
      <figcaption>
        <strong>{chart.title}</strong>
        <span>{chartCaption(chart)}</span>
      </figcaption>
      {chart.kind === 'line' && (
        <div className="diagnostics-stats">
          <span>峰值 <b>{peak}</b></span><span>末值 <b>{last.value}</b></span>
          <span>{chart.points.length} 个样本</span>
        </div>
      )}
      <canvas ref={canvas} style={{ height }} role="img" aria-label={chart.title + '，详细数值见数据表'} />
      <details>
        <summary>查看数据</summary>
        <div className="diagnostics-values">
          <table>
            <thead><tr><th>{chart.kind === 'line' ? '时间（UTC）' : '记录'}</th><th>数值 {chart.unit}</th></tr></thead>
            <tbody>{chart.points.map((point, i) => (
              <tr key={i}><td>{point.label}</td><td>{point.value}</td></tr>
            ))}</tbody>
          </table>
        </div>
      </details>
    </figure>
  );
}

function Screenshot({ source, root, index }: { source: InvestigationSource; root: string; index: number }) {
  const [expired, setExpired] = useState(false);
  const src = '/admin/api/v1/' + root + '/images/' + source.id;
  return (
    <figure className="diagnostics-screenshot">
      <figcaption>截图 {index} · {source.name}</figcaption>
      {expired ? <span>截图已过期或暂时无法读取</span> : (
        <a href={src} target="_blank" rel="noopener noreferrer" aria-label={'查看截图 ' + index + ' 原图'}>
          <img src={src} loading="lazy" alt={source.name} onError={() => setExpired(true)} />
        </a>
      )}
    </figure>
  );
}

export function AnswerVisuals({ turn, sources, root }: { turn: Turn; sources: InvestigationSource[]; root: string }) {
  return (
    <>
      {turn.charts?.map((chart, i) => <Chart key={i} chart={chart} />)}
      {turn.images?.map(index => {
        const source = sources[index - 1];
        return source?.kind === 'image' && <Screenshot key={source.id} source={source} root={root} index={index} />;
      })}
    </>
  );
}

export function Checks({ checks }: { checks?: string[] }) {
  const labels = checks?.map(tool => toolLabels[tool]).filter(Boolean);
  return labels?.length ? (
    <details className="diagnostics-checks">
      <summary>本轮调用了哪些工具</summary>
      <span>{labels.join(' · ')}</span>
    </details>
  ) : null;
}
