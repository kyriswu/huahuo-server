import { useState, type ReactNode } from 'react';
import { Icon } from './icons';

export function Pill({ children, tone = 'neutral' }: { children: ReactNode; tone?: 'neutral' | 'success' | 'warning' | 'danger' }) {
  return <span className="status-pill" data-tone={tone}>{children}</span>;
}

export function CopyValue({ value, displayValue = value, copyLabel = '复制' }: {
  value: string;
  displayValue?: string;
  copyLabel?: string;
}) {
  const [feedback, setFeedback] = useState('');
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setFeedback('已复制');
    } catch {
      setFeedback('复制失败');
    }
  }
  return <span className="inline-data">
    <code title={value} className="select-all">{displayValue}</code>
    <button type="button" aria-label={copyLabel} title={copyLabel} onClick={() => void copy()}><Icon name="copy" size={14} /></button>
    <span role="status" className={feedback ? 'inline-data-feedback' : 'sr-only'}>{feedback}</span>
  </span>;
}

export function PodName({ name }: { name: string }) {
  const displayValue = name.length > 15 ? `${name.slice(0, 8)}…${name.slice(-5)}` : name;
  return <CopyValue value={name} displayValue={displayValue} />;
}

export function SaveBar({ meta, detail, children }: { meta?: ReactNode; detail?: ReactNode; children: ReactNode }) {
  return <div className="configuration-savebar">
    <div className="configuration-save-meta">
      {meta && <span className="configuration-meta">{meta}</span>}
      {detail && <span className="configuration-meta" role="status">{detail}</span>}
    </div>
    <div className="configuration-save-actions">{children}</div>
  </div>;
}
