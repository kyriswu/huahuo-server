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
