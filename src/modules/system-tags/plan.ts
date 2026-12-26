export const maxTagImportRows = 1000;

export interface SystemTag {
  id: string;
  parentId: string | null;
  code: string;
  name: string;
  description: string | null;
  sortOrder: number;
  enabled: boolean;
}

export interface ImportRow {
  row: number;
  category: string;
  topic?: string;
  subtopic?: string;
  code?: string;
  description?: string;
  sortOrder?: string;
}

interface PreviewRow {
  row: number;
  category: string;
  topic: string;
  subtopic: string;
  status: 'add' | 'skip' | 'error';
  message: string;
}

const clean = (text = '') => text.normalize('NFC').trim();
const size = (text: string) => Array.from(text).length;
const invalidText = (value: string) => /[\p{Cc}\p{Cs}]/u.test(value);

export function normalize(input: ImportRow) {
  return {
    row: input.row, category: clean(input.category), topic: clean(input.topic), subtopic: clean(input.subtopic), code: clean(input.code),
    sortOrder: clean(input.sortOrder) || '0', description: clean(input.description),
  };
}

type Candidate = ReturnType<typeof normalize>;

export function issue(item: Candidate) {
  if (!item.category) return '请填写一级标签';
  if (item.subtopic && !item.topic) return '三级标签必须填写所属二级标签';
  if ([item.category, item.topic, item.subtopic].some(name => invalidText(name) || size(name) > 80)) return '名称最多 80 个字符，不能含换行或控制字符';
  if (item.code && (!/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(item.code) || item.code.toLowerCase() === 'other')) {
    return '编码须以字母开头，限 64 位字母、数字、下划线或短横线，保留 other';
  }
  if (!/^\d+$/.test(item.sortOrder) || Number(item.sortOrder) > 2147483647) return '排序须为 0 至 2147483647 的整数';
  if (size(item.description) > 500 || invalidText(item.description.replace(/[\r\n\t]/g, ''))) return '说明最多 500 个字符，不能含非法字符';
}

export function pathsFor<T extends SystemTag>(tags: T[]) {
  const byId = new Map(tags.map(tag => [tag.id, tag]));
  return tags.map(tag => {
    const path = [tag.name];
    let available = tag.enabled;
    let node = tag;
    while (node.parentId) {
      const parent = byId.get(node.parentId);
      if (!parent || path.length >= 3) throw new Error('SYSTEM_TAG_HIERARCHY_INVALID');
      path.unshift(parent.name);
      available = available && parent.enabled;
      node = parent;
    }
    return {...tag, available, path};
  });
}

export function tagPath(item: Candidate) {
  return [item.category, item.topic, item.subtopic].filter(Boolean);
}

// Use arrays as keys so that labels containing slashes are unambiguous.
// Resolve explicit parent rows before inferring any missing ancestors.
export function planImport(existing: SystemTag[], input: ImportRow[]) {
  const names = new Map(pathsFor(existing).map(tag => [JSON.stringify(tag.path), tag]));
  const codes = new Set(existing.map(t => t.code));
  const additions = new Map<string, Candidate>();
  const lines: PreviewRow[] = [];
  const numbers = new Set<number>();
  for (const raw of input) {
    const item = normalize(raw);
    const {row, category, topic, subtopic, code} = item;
    const path = tagPath(item);
    const key = JSON.stringify(path);
    const current = names.get(key);
    const prior = additions.get(key);
    const error = numbers.has(row) ? '行号重复' : issue(item);
    numbers.add(row);
    const line = (status: PreviewRow['status'], message: string) => lines.push({row, category, topic, subtopic, status, message});
    if (error) line('error', error);
    else if (current) {
      if (code && code !== current.code) line('error', '同名标签已有不同编码');
      else line('skip', '标签已存在，保留原配置');
    } else if (prior) {
      if (code !== prior.code || Number(item.sortOrder) !== Number(prior.sortOrder) || item.description !== prior.description) {
        line('error', `与第 ${prior.row} 行同名但配置不同`);
      } else line('skip', `与第 ${prior.row} 行重复`);
    } else if (path.some((_, i) => i > 0 && names.get(JSON.stringify(path.slice(0, i)))?.available === false)) {
      line('error', '上级标签已停用');
    } else if (code && codes.has(code)) line('error', '编码已被其他标签使用');
    else {
      if (code) codes.add(code);
      additions.set(key, item);
      line('add', subtopic ? '新增三级标签' : topic ? '新增二级标签' : '新增一级标签');
    }
  }
  const implicit: string[] = [];
  const siblingCounts = new Map<string, number>();
  for (const item of [...additions.values()]) {
    const path = tagPath(item);
    for (let depth = 1; depth < path.length; depth++) {
      const prefix = path.slice(0, depth);
      const key = JSON.stringify(prefix);
      if (names.has(key) || additions.has(key)) continue;
      // Keep inferred parents in first-appearance order rather than sorting UUIDs.
      const parentKey = JSON.stringify(prefix.slice(0, -1));
      const order = (siblingCounts.get(parentKey) ?? 0) + 1;
      siblingCounts.set(parentKey, order);
      additions.set(key, normalize({row: item.row, category: item.category, topic: prefix[1], sortOrder: String(order)}));
      implicit.push(prefix.join(' / '));
    }
  }
  const ordered = [...additions.values()].sort((a,b) => tagPath(a).length - tagPath(b).length);
  const categories = ordered.filter(item => !item.topic).length;
  const subtopics = ordered.filter(item => item.subtopic).length;
  return {
    ordered,
    preview: { lines, implicit, categories, topics: ordered.length - categories - subtopics, subtopics,
      skipped: lines.filter(item => item.status === 'skip').length,
      errors: lines.filter(item => item.status === 'error').length },
  };
}
