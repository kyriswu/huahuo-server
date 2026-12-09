export type PromptSelection = { start: number; end: number };

export function insertPromptVariable(value: string, name: string, selection: PromptSelection | undefined, maxLength: number) {
  const start = Math.max(0, Math.min(selection?.start ?? value.length, value.length));
  const end = Math.max(start, Math.min(selection?.end ?? start, value.length));
  const placeholder = '{{' + name + '}}';
  const next = value.slice(0, start) + placeholder + value.slice(end);
  return next.length <= maxLength ? { value: next, caret: start + placeholder.length } : undefined;
}
