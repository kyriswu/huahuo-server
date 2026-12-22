import { Button } from 'antd';
import { useState } from 'react';
import type { DiagnosticResult } from '../../../src/contracts/diagnostics';
import { Icon } from '../icons';

const time = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
});
const sourceLabels = {
  client: '手机日志', database: '业务记录', loki: '服务日志',
};
const confidenceLabels = {
  confirmed: '已核对', partial: '部分证据', 'needs-info': '待核实',
};
const lokiLabels = { matched: '已关联', 'no-match': '无已归属记录', unavailable: '暂不可用', unscoped: '等待明确对象' };

function CopyReply({ value, label }: { value: string; label: string }) {
  const [status, setStatus] = useState('');
  async function copy() {
    try { await navigator.clipboard.writeText(value); setStatus('已复制'); }
    catch { setStatus('请选中文案复制'); }
  }
  return <span className="diagnostics-copy">
    <Button size="small" type="text" icon={<Icon name="copy" size={14} />} onClick={() => void copy()} aria-label={label}>复制</Button>
    {status && <small role="status">{status}</small>}
  </span>;
}

export function Finding({ result, select }: { result: DiagnosticResult; select?: (id: string) => void }) {
  const { report } = result;
  return <article className="diagnostics-finding">
    <span className={`diagnostics-confidence diagnostics-${report.confidence}`}>{confidenceLabels[report.confidence]}</span>
    <h3>{report.title}</h3>
    <p>{report.explanation}</p>
    {result.choices.length > 0 && <div className="diagnostics-choice">
      <p>选择用户反馈对应的记录（北京时间）</p>
      {result.choices.map(choice => <Button key={choice.id} block onClick={() => select?.(choice.id)} disabled={!select}>{choice.label}</Button>)}
    </div>}
    {report.customerReply && <div className="diagnostics-reply">
      <div className="diagnostics-reply-heading"><strong>可回复用户</strong><CopyReply value={report.customerReply} label="复制给用户的回复" /></div>
      <p>{report.customerReply}</p>
    </div>}
    <p className="diagnostics-next">{report.nextStep}</p>
    <details className="diagnostics-details">
      <summary>排查依据{result.evidence.length ? `（${result.evidence.length}）` : ''}</summary>
      <p className="diagnostics-sources">业务库 {result.sources.database === 'read' ? '已查询' : result.sources.database === 'unavailable' ? '暂不可用' : '未查询'} · Loki {lokiLabels[result.sources.loki]}</p>
      <ul>{result.evidence.map((item, index) => <li key={index}><time dateTime={item.at}>{time.format(new Date(item.at))}</time><span>{sourceLabels[item.source]} · {item.summary}</span></li>)}</ul>
      {result.sources.loki === 'no-match' && <p>在本次限定时段和已核实对象内没有查到日志。日志可能未被采集或已过期。</p>}
    </details>
    {result.engineering && <details className="diagnostics-details">
      <summary>研发核查信息</summary>
      <div className="diagnostics-reply-heading"><span>内部排查记录</span><CopyReply label="复制研发排查信息" value={[
        report.title, ...result.engineering.details, ...result.engineering.codeLocations, report.nextStep,
      ].join('\n')} /></div>
      <ul className="diagnostics-technical">{[...result.engineering.details, ...result.engineering.codeLocations].map((line, index) => <li key={index}>{line}</li>)}</ul>
    </details>}
  </article>;
}
