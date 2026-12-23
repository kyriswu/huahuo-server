import { isAppConfigKey } from './constraints.js';
import { maxConfigFileMB } from './file-limits.js';
import type { JsonValue } from './model.js';

export const widgets = {
  input: '单行文本',
  textarea: '多行文本',
  number: '数字',
  switch: '开关',
  select: '下拉选择',
  multiSelect: '多选',
  random: '随机值',
  image: '图片上传',
  file: '文件上传',
  url: '链接',
  datetime: '日期时间',
  color: '颜色',
  json: 'JSON',
};
export const modes = { scalar: '单值', object: '单对象', list: '列表' };
export type Widget = keyof typeof widgets;
export type RandomGroup = { id: string; name: string; count: number; values: string[] };
export type TemplateField = {
  groups?: RandomGroup[];
  key: string;
  label: string;
  component: Widget;
  required?: boolean;
  showInList?: boolean;
  hidden?: boolean;
  placeholder?: string;
  help?: string;
  defaultValue?: JsonValue;
  options?: { label: string; value: string }[];
  maxLength?: number;
  min?: number;
  max?: number;
  precision?: number;
  maxSizeMB?: number;
  accept?: string[];
  allowExternalUrl?: boolean;
  protocol?: 'https' | 'huahuoai' | 'auto';
};
export type Definition = {
  mode: keyof typeof modes;
  sortable: boolean;
  publishable: boolean;
  fields: TemplateField[];
};
export type ConfigTemplate = {
  id: string;
  code: string;
  name: string;
  definition: Definition;
  revision: number;
  uses: number;
  hasRecords: boolean;
};
export type ConfigRecord = {
  id: string;
  data: Record<string, JsonValue>;
  enabled: boolean;
  previews?: Record<string, string>;
  ossUrls?: Record<string, string>;
};
export type TemplateBinding = { templateId: string; accessScope: 'public' | 'authenticated' };

const text = (s: unknown, limit = 120) => typeof s === 'string' && !!s.trim() && s.length <= limit;
function validLink(value: string, protocol?: TemplateField['protocol']) {
  if (value.length > 4096 || /[\s\\\p{Cc}]/u.test(value)) return false;
  try {
    const parsed = new URL(value);
    if (!parsed.hostname || parsed.username || parsed.password) return false;
    if (value.startsWith('https://')) return protocol !== 'huahuoai' && /^https:\/\/[^/?#]/.test(value);
    decodeURIComponent(value);
    return (
      protocol !== 'https' &&
      /^huahuoai:\/\/[a-zA-Z][a-zA-Z0-9_-]*(\?[^#]*)?$/.test(value) &&
      new Set(parsed.searchParams.keys()).size === parsed.searchParams.size
    );
  } catch {
    return false;
  }
}

export function fieldError(field: TemplateField, value: unknown): string | undefined {
  const invalid = '请检查「' + field.label + '」的格式和取值范围';
  if (
    value === undefined ||
    (typeof value === 'string' && !value.trim()) ||
    (field.component === 'multiSelect' && Array.isArray(value) && !value.length)
  ) {
    if (field.required) return '请填写「' + field.label + '」';
    if (
      value === undefined ||
      (value === '' && ['input', 'textarea', 'url', 'image', 'file', 'datetime', 'color'].includes(field.component))
    )
      return;
  }
  const choice = (v: unknown) => field.options?.some((option) => option.value === v);
  switch (field.component) {
    case 'switch':
      return typeof value === 'boolean' ? undefined : invalid;
    case 'number':
      return typeof value === 'number' &&
        Number.isFinite(value) &&
        value >= (field.min ?? -Infinity) &&
        value <= (field.max ?? Infinity) &&
        (field.precision === undefined || Number(value.toFixed(field.precision)) === value)
        ? undefined
        : invalid;
    case 'random':
      if (field.groups) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid;
        for (const [id, count] of Object.entries(value)) {
          const group = field.groups.find(g => g.id === id);
          if (!group) return invalid;
          if (typeof count !== 'number' || !Number.isInteger(count) || count < 1 || count > group.values.length)
            return '「' + group.name + '」的抽取数量必须是 1 到 ' + group.values.length + ' 之间的整数';
        }
        return;
      }
      return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= (field.options?.length ?? 0)
        ? undefined
        : '「' + field.label + '」的抽取数量必须是 1 到 ' + (field.options?.length ?? 0) + ' 之间的整数';
    case 'select':
      return choice(value) ? undefined : invalid;
    case 'multiSelect':
      return Array.isArray(value) &&
        value.every(choice) &&
        new Set(value).size === value.length &&
        value.length <= (field.maxLength ?? 100)
        ? undefined
        : invalid;
    case 'json':
      return field.required && value === null ? invalid : undefined;
    case 'image':
    case 'file':
      return field.allowExternalUrl && typeof value === 'string' && validLink(value, 'https') ? undefined : invalid;
    case 'url':
      return typeof value === 'string' && validLink(value, field.protocol) ? undefined : invalid;
    case 'color':
      return typeof value === 'string' && /^#[\da-f]{6}$/i.test(value) ? undefined : invalid;
    case 'datetime':
      return typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d/.test(value) && Number.isFinite(Date.parse(value))
        ? undefined
        : invalid;
    default:
      return typeof value === 'string' && [...value].length <= (field.maxLength ?? 10000) ? undefined : invalid;
  }
}

export function definitionError(d: Definition): string | undefined {
  if (
    !d ||
    typeof d.mode !== 'string' ||
    !Object.hasOwn(modes, d.mode) ||
    typeof d.sortable !== 'boolean' ||
    typeof d.publishable !== 'boolean' ||
    !Array.isArray(d.fields) ||
    !d.fields.length ||
    d.fields.length > 40
  )
    return '请选择数据模式并设置 1 至 40 个字段';
  if (d.mode !== 'list' && d.sortable) return '仅列表支持排序';
  if (d.mode === 'scalar' && d.fields.length !== 1) return '单值模式需要一个字段';
  const used = new Set<string>();
  for (const f of d.fields) {
    if (
      !f ||
      typeof f.key !== 'string' ||
      !isAppConfigKey(f.key) ||
      used.has(f.key) ||
      !text(f.label) ||
      typeof f.component !== 'string' ||
      !Object.hasOwn(widgets, f.component)
    )
      return '请检查字段名称、组件和唯一的字段标识';
    used.add(f.key);
    if (
      [f.required, f.hidden, f.showInList, f.allowExternalUrl].some((v) => v !== undefined && typeof v !== 'boolean') ||
      [f.placeholder, f.help].some((v) => v !== undefined && (typeof v !== 'string' || v.length > 500)) ||
      [f.min, f.max].some((v) => v !== undefined && !Number.isFinite(v)) ||
      (f.min ?? -Infinity) > (f.max ?? Infinity) ||
      (f.precision !== undefined && (!Number.isInteger(f.precision) || f.precision < 0 || f.precision > 12)) ||
      (f.maxLength !== undefined && (!Number.isInteger(f.maxLength) || f.maxLength < 1 || f.maxLength > 100000)) ||
      (f.maxSizeMB !== undefined && (!Number.isInteger(f.maxSizeMB) || f.maxSizeMB < 1 || f.maxSizeMB > maxConfigFileMB)) ||
      (f.protocol !== undefined && !['https', 'huahuoai', 'auto'].includes(f.protocol)) ||
      (f.accept !== undefined &&
        (!Array.isArray(f.accept) || f.accept.some((e) => typeof e !== 'string' || !/^[a-z0-9]{1,12}$/.test(e))))
    )
      return '请检查「' + f.label + '」的字段设置';
    if (f.groups !== undefined) {
      if (f.component !== 'random' || f.options !== undefined || f.defaultValue !== undefined ||
          !Array.isArray(f.groups) || !f.groups.length || f.groups.length > 100)
        return '请为「' + f.label + '」设置 1 至 100 个随机分组';
      const ids = new Set<string>();
      for (const group of f.groups) {
        if (!group || typeof group.id !== 'string' || !isAppConfigKey(group.id) || ids.has(group.id) || !text(group.name))
          return '请填写「' + f.label + '」的分组名称并检查分组标识';
        ids.add(group.id);
        const { values, name, count } = group;
        if (!Array.isArray(values) || !values.length || values.length > 100 ||
            values.some(v => !text(v) || v !== v.trim()) || new Set(values).size !== values.length)
          return '请为「' + name + '」设置 1 至 100 个不重复的候选值，每项最多 120 个字符，首尾不能有空格';
        if (!Number.isInteger(count) || count < 1 || count > values.length)
          return '「' + name + '」的默认抽取数量必须是 1 到 ' + values.length + ' 之间的整数';
      }
    } else if (f.options !== undefined || ['select', 'multiSelect', 'random'].includes(f.component)) {
      if (
        !Array.isArray(f.options) ||
        !f.options.length ||
        f.options.length > 100 ||
        f.options.some((o) => !o || !text(o.value) || !text(o.label)) ||
        new Set(f.options.map((o) => o.value)).size !== f.options.length
      )
        return '请为「' + f.label + '」设置有效且不重复的选项';
    }
    if (f.component === 'random' && f.options?.some((o) => o.value !== o.value.trim()))
      return '「' + f.label + '」的候选值首尾不能有空格';
    if (f.defaultValue !== undefined && fieldError(f, f.defaultValue)) return '请检查「' + f.label + '」的默认值';
  }
  if (d.fields.every((f) => f.hidden)) return '至少需要一个返回给 App 的字段';
}
