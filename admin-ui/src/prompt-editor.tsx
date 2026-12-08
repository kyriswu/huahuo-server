import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';

import { Button } from 'antd';

import { insertPromptVariable, type PromptSelection } from './prompt-insertion';
import { matchPromptVariables } from '../../src/modules/ai-templates/prompt-variables.js';

export function PromptEditor({ value, maxLength, onChange, labelAside, variables = [], disabled = false }: {
  value: string;
  maxLength: number;
  onChange: (value: string) => void;
  labelAside?: ReactNode;
  variables?: readonly string[];
  disabled?: boolean;
}) {
  const id = useId();
  const textarea = useRef<HTMLTextAreaElement>(null);
  const highlights = useRef<HTMLDivElement>(null);
  const [selection, setSelection] = useState<PromptSelection>();
  const pendingCaret = useRef<number | null>(null);
  const colors = new Map<string, number>();
  const counts = new Map<string, number>();
  const content: ReactNode[] = [];
  let offset = 0;
  for (const { name, start, end } of matchPromptVariables(value)) {
    // Space successive variables around the hue wheel while keeping repeats the same color.
    const hue = colors.get(name) ?? (215 + colors.size * 137.508) % 360;
    colors.set(name, hue);
    counts.set(name, (counts.get(name) ?? 0) + 1);
    content.push(value.slice(offset, start));
    content.push(<mark key={start} style={{ backgroundColor: `hsl(${hue} 80% 88%)` }}>{value.slice(start, end)}</mark>);
    offset = end;
  }
  content.push(value.slice(offset));
  // The textarea reserves a line after the last newline, including when empty.
  if (value.endsWith('\n')) content.push('\u200b');

  function syncScroll() {
    if (highlights.current && textarea.current) highlights.current.scrollTop = textarea.current.scrollTop;
  }
  function rememberSelection(field: HTMLTextAreaElement) {
    const { selectionStart: start, selectionEnd: end } = field;
    setSelection(current => current?.start === start && current.end === end ? current : { start, end });
  }

  function insertVariable(name: string) {
    if (disabled || !textarea.current) return;
    const next = insertPromptVariable(value, name, selection, maxLength);
    if (!next) return;
    pendingCaret.current = next.caret;
    setSelection({ start: next.caret, end: next.caret });
    onChange(next.value);
  }

  useLayoutEffect(() => {
    const field = textarea.current;
    if (field && pendingCaret.current !== null) {
      const caret = pendingCaret.current;
      pendingCaret.current = null;
      field.focus({ preventScroll: true });
      field.setSelectionRange(caret, caret);
    }
    syncScroll();
  }, [value, selection]);

  return (
    <div className="grid min-w-0 gap-2">
      <div className="template-prompt-heading">
        <label htmlFor={id} className="font-medium">系统提示词</label>
        {labelAside}
      </div>
      <div className="prompt-editor">
        <div aria-hidden="true" className="prompt-editor-highlights" ref={highlights}>{content}</div>
        <textarea id={id} ref={textarea} aria-describedby={`${id}-hint`} rows={8} maxLength={maxLength}
          value={value} readOnly={disabled} onSelect={event => rememberSelection(event.currentTarget)}
          onChange={event => { rememberSelection(event.currentTarget); onChange(event.currentTarget.value); }} onScroll={syncScroll} />
      </div>
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 text-xs leading-5 text-console-muted">
        <p id={`${id}-hint`}>点击变量插入到光标处；输入 <code>{'{{变量名}}'}</code> 后自动高亮。</p>
        <span className="ms-auto tabular-nums">{value.length} / {maxLength}</span>
      </div>
      {!!variables.length && <div className="template-variable-actions" role="group" aria-label="插入变量">
        <span>插入变量</span>
        {[...new Set(variables)].map(variable => {
          const placeholder = '{{' + variable + '}}';
          const count = counts.get(variable) ?? 0;
          const selectedLength = selection ? Math.max(0, Math.min(value.length, selection.end) - Math.min(value.length, selection.start)) : 0;
          return <Button size="small" key={variable} disabled={disabled || value.length - selectedLength + placeholder.length > maxLength}
            aria-label={`插入 ${placeholder}，已使用 ${count} 次`} onClick={() => insertVariable(variable)}>
            {placeholder}
            <span className="template-variable-count" data-repeated={count > 1}
              title={count > 1 ? `已引用 ${count} 次，请确认是否需要重复使用` : `已引用 ${count} 次`}>{count} 次</span>
          </Button>;
        })}
      </div>}
    </div>
  );
}
