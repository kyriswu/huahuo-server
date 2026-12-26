import { describe, expect, it } from 'vitest';
import { buildDropEmptyTable } from '../../src/release/drop-empty-table.js';
import { assertGuardedDrops, guardedDropTargets, schemaChanges, type Relation } from '../../src/release/schema-changes.js';

const relation = (oid: string, name: string): Relation => ({ oid, name, columns: [], constraints: [] });
const legacy = relation('101', 'public.legacy_items');
const other = relation('102', 'public.other_items');
const targetFor = guardedDropTargets([legacy, other]);
const legacySql = buildDropEmptyTable('legacy_items').migrationSql;

describe('guarded drops in the migration rehearsal', () => {
  it('checks actual removals while allowing added and renamed tables', () => {
    const renamed = relation(legacy.oid, 'public.archive_items');
    expect(schemaChanges([legacy], [renamed, other]))
      .toEqual(['Renamed table public.legacy_items → public.archive_items']);
    expect(() => assertGuardedDrops([legacy], [renamed, other], new Set())).not.toThrow();
    expect(() => assertGuardedDrops([legacy], [relation(other.oid, legacy.name)], new Set()))
      .toThrow('RELEASE_DROP_TABLE_GUARD_REQUIRED');
  });

  it('does not credit the original table for a guarded drop of its same-name replacement', () => {
    const replacement = relation('201', legacy.name);
    expect(targetFor(legacySql)).toEqual(legacy);
    expect(() => assertGuardedDrops([legacy], [], new Set([replacement.oid])))
      .toThrow('RELEASE_DROP_TABLE_GUARD_REQUIRED');
  });

  it('accepts one standard migration per removed table and normalizes line endings', () => {
    const order = relation(other.oid, 'public."order"');
    const orderSql = buildDropEmptyTable('order').migrationSql;
    expect(schemaChanges([legacy, order], [])).toEqual([
      'Removed table public.legacy_items', 'Removed table public."order"',
    ]);
    const lookup = guardedDropTargets([legacy, order]);
    expect(lookup('  ' + legacySql.replaceAll('\n', '\r\n'))).toEqual(legacy);
    expect(lookup(orderSql)).toEqual(order);
    expect(() => assertGuardedDrops([legacy, order], [], new Set([legacy.oid, order.oid]))).not.toThrow();
    expect(() => assertGuardedDrops([legacy, order], [], new Set([legacy.oid])))
      .toThrow('RELEASE_DROP_TABLE_GUARD_REQUIRED');
  });

  it.each([
    '',
    'DROP TABLE public.legacy_items;',
    buildDropEmptyTable('other_items').migrationSql,
    'TRUNCATE TABLE public.legacy_items;\n' + legacySql,
    `/* ${legacySql} */ DROP TABLE public.legacy_items;`,
  ])('rejects a migration that does not match the guard for the removed table', sql => {
    expect(guardedDropTargets([legacy])(sql)).toBeUndefined();
  });

  it.each(['private.legacy_items', 'public.schema_migrations', 'public."MixedCase"'])(
    'rejects unsupported removed tables (%s)', name => {
      const before = [relation(legacy.oid, name)];
      expect(guardedDropTargets(before)(legacySql)).toBeUndefined();
      expect(() => assertGuardedDrops(before, [], new Set())).toThrow('RELEASE_DROP_TABLE_GUARD_REQUIRED');
    },
  );
});
