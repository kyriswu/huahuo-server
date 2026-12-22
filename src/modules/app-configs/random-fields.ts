import type { JsonValue } from './model.js';
import type { ConfigRecord, Definition } from './template.js';

export type RandomFields = {
  mode: Definition['mode'];
  pools: { key: string; values: string[] }[];
};

export function publishedRandomFields(definition: Definition, rows: ConfigRecord[]): RandomFields | null {
  const pools = definition.fields
    .filter(f => f.component === 'random' && !f.hidden && rows.some(r => r.enabled && r.data[f.key] !== undefined))
    .map(f => ({ key: f.key, values: f.options!.map(o => o.value) }));
  return pools.length ? { mode: definition.mode, pools } : null;
}

export function drawValues(values: readonly string[], count: number) {
  if (!Number.isInteger(count) || count < 1 || count > values.length) throw new RangeError('Invalid draw count');
  const pool = [...values];
  for (let i = 0; i < count; i++) {
    const j = i + Math.floor(Math.random() * (pool.length - i));
    [pool[i], pool[j]] = [pool[j]!, pool[i]!];
  }
  return pool.slice(0, count);
}

// The snapshot holds a valid sample for old readers. Its length is the per-row draw count.
// Only explicitly declared fields are sampled, never nested user JSON or hidden fields.
export function sampleConfig(value: JsonValue, rules: RandomFields | null): JsonValue {
  if (!rules) return value;
  const { mode, pools } = rules;
  if (mode === 'scalar') return Array.isArray(value) ? drawValues(pools[0]!.values, value.length) : value;
  function sampleRow(row: JsonValue): JsonValue {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return row;
    const result = { ...row };
    for (const { key, values } of pools) {
      const sample = row[key];
      if (Array.isArray(sample)) result[key] = drawValues(values, sample.length);
    }
    return result;
  }
  return mode === 'list' && Array.isArray(value) ? value.map(sampleRow) : sampleRow(value);
}
