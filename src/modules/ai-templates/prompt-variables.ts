import type { SceneKey, Template } from './model.js';

const placeholder = /\{\{([^{}]*)\}\}/gu;
export type TemplateConstant = { name: string; value: string };
export const reservedPromptVariables = ['templateTitle', 'sourceTitle', 'currentTime'] as const;
export const systemPromptVariables = {
  content_asset_outline: [...reservedPromptVariables],
  basic_positioning: [],
  content_asset_insight: ['templateTitle', 'sourceTitle'],
  editor_polish: ['templateTitle', 'currentTime'],
} as const satisfies Record<SceneKey, readonly string[]>;

type VariableMatch = { name: string; start: number; end: number };
export function matchPromptVariables(prompt: string): VariableMatch[] {
  const variables: VariableMatch[] = [];
  for (const { 1: value, index: start, 0: token } of prompt.matchAll(placeholder)) {
    const name = value?.trim();
    if (name) variables.push({ name, start, end: start + token.length });
  }
  return variables;
}

export function validTemplateConstants(constants: readonly TemplateConstant[]): boolean {
  const names = new Set<string>();
  const reserved: readonly string[] = reservedPromptVariables;
  if (constants.length > 50) return false;
  for (const { name, value } of constants) {
    if (!name || name.length > 64 || /[{}\s\p{Cc}\p{Surrogate}]/u.test(name)
        || reserved.includes(name) || names.has(name) || value.length > 10_000
        || value.includes('\u0000') || /\p{Surrogate}/u.test(value)) return false;
    names.add(name);
  }
  const definitions = new Map(constants.map(item => [item.name, item.value]));
  const depths = new Map<string, number>();
  function depth(name: string, visiting: Set<string>): number {
    if (visiting.has(name)) return Infinity;
    const cached = depths.get(name);
    if (cached !== undefined) return cached;
    visiting.add(name);
    let result = 1;
    for (const variable of matchPromptVariables(definitions.get(name) ?? '')) {
      if (definitions.has(variable.name)) result = Math.max(result, 1 + depth(variable.name, visiting));
      if (result > 8) break;
    }
    visiting.delete(name);
    depths.set(name, result);
    return result;
  }
  return constants.every(item => depth(item.name, new Set()) <= 8);
}

export function renderPrompt(
  scene: SceneKey, template: Template, sourceTitle: string,
  variables: Readonly<Record<string, string>>, maxLength: number,
  context: { constants?: readonly TemplateConstant[]; now?: Date } = {},
): string | undefined {
  const builtInNames: readonly string[] = systemPromptVariables[scene];
  const values: Readonly<Record<string, string>> = {
    templateTitle: template.title, sourceTitle,
    currentTime: (context.now ?? new Date()).toISOString(),
  };
  const constants = new Map(context.constants?.map(item => [item.name, item.value]));
  const parts: string[] = [];
  let length = 0;
  let trailing: string[] = [];
  let trailingLength = 0;
  let steps = 0;
  function append(value: string): boolean {
    // Preserve the existing trim-before-size-check behavior without joining large expansions.
    const chunk = length === 0 ? value.trimStart() : value;
    const body = chunk.trimEnd();
    if (body) {
      if (length + trailingLength + body.length > maxLength) return false;
      for (const part of trailing) parts.push(part);
      parts.push(body);
      length += trailingLength + body.length;
      trailing = [];
      trailingLength = 0;
    }
    const whitespace = chunk.slice(body.length);
    trailingLength += whitespace.length;
    // If this whitespace becomes internal, the budget will fail before it is joined.
    if (trailingLength <= maxLength) trailing.push(whitespace);
    return true;
  }
  function expand(text: string, visiting: ReadonlySet<string>): boolean {
    let offset = 0;
    for (const { name, start, end } of matchPromptVariables(text)) {
      // Bound work even for repeated, deeply nested constants that expand to empty text.
      if (++steps > 50_000 || !append(text.slice(offset, start))) return false;
      if (builtInNames.includes(name)) {
        if (!append(values[name] ?? '')) return false;
      } else if (constants.has(name)) {
        if (visiting.has(name) || visiting.size >= 8) return false;
        if (!expand(constants.get(name)!, new Set([...visiting, name]))) return false;
      } else if (!append(Object.hasOwn(variables, name) ? variables[name]! : '')) return false;
      offset = end;
    }
    return append(text.slice(offset));
  }
  return expand(template.prompt, new Set()) ? parts.join('') : undefined;
}
