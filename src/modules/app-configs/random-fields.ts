import type { JsonValue } from './model.js';
import type { ConfigRecord, Definition, RandomGroup } from './template.js';

type Pool = {
  key: string;
  // Keep the flat pool readable by previous API versions during rolling upgrades.
  values: string[];
  groups?: { size: number; counts: number[] }[];
};
export type RandomFields = { mode: Definition['mode']; pools: Pool[] };

// Only explicit per-record overrides are stored. Stable IDs survive sorting and renaming.
export function groupCount(group: RandomGroup, overrides: JsonValue | undefined) {
  const count = overrides && typeof overrides === 'object' && !Array.isArray(overrides) && overrides[group.id];
  return typeof count === 'number' ? count : group.count;
}

export function publishedRandomFields(definition: Definition, rows: ConfigRecord[]): RandomFields | null {
  const active = rows.filter(row => row.enabled);
  const pools: Pool[] = [];
  for (const { component, key, hidden, options, groups } of definition.fields) {
    if (component !== 'random' || hidden || !active.some(r => Object.hasOwn(r.data, key))) continue;
    if (groups) {
      pools.push({
        key,
        values: groups.flatMap(g => g.values),
        groups: groups.map(g => ({ size: g.values.length, counts: active.map(r => groupCount(g, r.data[key])) })),
      });
    } else {
      pools.push({ key, values: options!.map(o => o.value) });
    }
  }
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

function drawPool(pool: Pool, row: number, length: number) {
  if (!pool.groups) return drawValues(pool.values, length);
  let offset = 0;
  return pool.groups.flatMap(({ size, counts }) => {
    const values = pool.values.slice(offset, offset + size);
    offset += size;
    return drawValues(values, counts[row]!);
  });
}

// The snapshot holds a valid sample for old readers. Counts are indexed by visible row.
// Only explicitly declared fields are sampled, never nested user JSON or hidden fields.
export function sampleConfig(value: JsonValue, rules: RandomFields | null): JsonValue {
  if (!rules) return value;
  const { mode, pools } = rules;
  if (mode === 'scalar') return Array.isArray(value) ? drawPool(pools[0]!, 0, value.length) : value;
  function sampleRow(row: JsonValue, index = 0): JsonValue {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return row;
    const result = { ...row };
    for (const pool of pools) {
      const sample = row[pool.key];
      if (Array.isArray(sample)) result[pool.key] = drawPool(pool, index, sample.length);
    }
    return result;
  }
  return mode === 'list' && Array.isArray(value) ? value.map(sampleRow) : sampleRow(value);
}
