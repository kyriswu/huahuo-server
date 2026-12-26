import { afterEach, expect, it, vi } from 'vitest';
import type { JsonValue } from '../../src/modules/app-configs/model.js';
import { drawValues, publishedRandomFields, sampleConfig } from '../../src/modules/app-configs/random-fields.js';
import { definitionError, fieldError, type Definition } from '../../src/modules/app-configs/template.js';

const options = ['a', 'b', 'c'].map(value => ({ label: value.toUpperCase(), value }));
const definition: Definition = {
  mode: 'list', publishable: true, sortable: false,
  fields: [{ key: 'picks', label: '推荐', component: 'random', options }],
};

afterEach(() => vi.restoreAllMocks());

const groups = [
  { id: 'a', name: '第一组', values: ['a1', 'a2', 'a3'], count: 2 },
  { id: 'b', name: '第二组', values: ['b1', 'b2'], count: 1 },
];
const grouped: Definition = {
  ...definition, fields: [{ key: 'picks', label: '推荐', component: 'random', groups }],
};

it('allows only valid grouped templates and per-group integer overrides', () => {
  const field = grouped.fields[0]!;
  const first = groups[0]!;
  expect(definitionError(grouped)).toBeUndefined();
  for (const change of [
    { component: 'select' }, { options }, { defaultValue: 1 }, { groups: [] }, { groups: [first, first] },
    ...[{ id: '__proto__' }, { name: '' }, { count: 0 }, { count: 1.5 }, { count: 4 },
      { values: [] }, { values: ['x', 'x'] }, { values: ['x', ' '] }, { values: [' x', 'y'] },
    ].map(patch => ({ groups: [{ ...first, ...patch }] })),
  ]) expect(definitionError({ ...grouped, fields: [{ ...field, ...change }] } as Definition)).toBeTruthy();
  for (const value of [null, 1, [], { unknown: 1 }, { a: '2' }, { a: 1.5 }, { a: 0 }, { b: 3 }])
    expect(fieldError(field, value)).toBeTruthy();
  for (const value of [undefined, {}, { a: 1, b: 2 }]) expect(fieldError(field, value)).toBeUndefined();
});

it('keeps grouped counts aligned with visible rows including omissions, and preserves group order', () => {
  const rows = [undefined, { a: 1 }, {}, { a: 1, b: 2 }].map((picks, i) => ({
    id: String(i), enabled: i !== 1, data: (picks ? { picks } : {}) as Record<string, JsonValue>,
  }));
  const rules = publishedRandomFields(grouped, rows);
  const snapshot = [{}, { picks: ['x', 'y', 'z'] }, { picks: ['x', 'y', 'z'] }] as JsonValue;
  const random = vi.spyOn(Math, 'random').mockReturnValue(0);
  expect(sampleConfig(snapshot, rules)).toEqual([{}, { picks: ['a1', 'a2', 'b1'] }, { picks: ['a1', 'b1', 'b2'] }]);
  random.mockReturnValue(0.99);
  expect(sampleConfig(snapshot, rules)).toEqual([{}, { picks: ['a3', 'a1', 'b2'] }, { picks: ['a3', 'b2', 'b1'] }]);
  const scalar = publishedRandomFields({ ...grouped, mode: 'scalar', fields: [{
    ...grouped.fields[0]!, groups: groups.toReversed(),
  }] }, [rows[3]!]);
  expect(sampleConfig(['b1', 'b2', 'a1'], scalar)).toEqual(['b2', 'b1', 'a3']);
  const overlap = groups.map(g => ({ ...g, count: 1, values: ['shared'] }));
  expect(sampleConfig(['a', 'b'], publishedRandomFields({
    ...grouped, mode: 'scalar', fields: [{ ...grouped.fields[0]!, groups: overlap }],
  }, [rows[2]!]))).toEqual(['shared', 'shared']);
});

it('validates the pool and integer draw count including optional and required values', () => {
  const field = definition.fields[0]!;
  expect(definitionError(definition)).toBeUndefined();
  for (const values of [[], [options[0]!, options[0]!], [{ label: 'A', value: ' a' }], Array(101).fill(options[0])]) {
    expect(definitionError({ ...definition, fields: [{ ...field, options: values }] })).toBeTruthy();
  }
  expect(definitionError({ ...definition, fields: [{ ...field, defaultValue: 4 }] })).toBeTruthy();
  for (const count of [0, -1, 4, 1.5, '2', null, ['a']]) expect(fieldError(field, count)).toBeTruthy();
  for (const count of [undefined, 1, 3]) expect(fieldError(field, count)).toBeUndefined();
  expect(fieldError({ ...field, required: true }, undefined)).toBeTruthy();
});

it('draws without replacement and never mutates the pool or the published sample', () => {
  const pool = ['a', 'b', 'c'];
  const random = vi.spyOn(Math, 'random').mockReturnValue(0);
  expect(drawValues(pool, 3)).toEqual(pool);
  const rules = publishedRandomFields(definition, [{ id: 'one', enabled: true, data: { picks: 2 } }]);
  const snapshot: Record<string, JsonValue>[] = [{ picks: ['b', 'c'], nested: { picks: ['b'] } }, { picks: ['a'] }, {}];
  expect(sampleConfig(snapshot, rules)).toEqual([{ picks: ['a', 'b'], nested: { picks: ['b'] } }, { picks: ['a'] }, {}]);
  random.mockReturnValue(0.99);
  expect(sampleConfig(snapshot, rules)).toEqual([{ picks: ['c', 'a'], nested: { picks: ['b'] } }, { picks: ['c'] }, {}]);
  expect(sampleConfig({ picks: ['b'], extra: 7 }, { mode: 'object', pools: rules!.pools }))
    .toEqual({ picks: ['c'], extra: 7 });
  expect(sampleConfig(['a'], { mode: 'scalar', pools: rules!.pools })).toEqual(['c']);
  expect(snapshot[0]?.picks).toEqual(['b', 'c']);
  expect(drawValues(pool, 3)).toEqual(['c', 'a', 'b']);
  expect(pool).toEqual(['a', 'b', 'c']);
  expect(publishedRandomFields(definition, [{ id: 'one', enabled: false, data: { picks: 1 } }])).toBeNull();
});
