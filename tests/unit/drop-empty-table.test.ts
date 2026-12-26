import { describe, expect, it } from 'vitest';
import { assertMigrationTransactionBoundary } from '../../src/db/migration-files.js';
import { buildDropEmptyTable } from '../../src/release/drop-empty-table.js';

describe('empty table deletion SQL', () => {
  it('locks and checks the same table before a restricted drop', () => {
    const { migrationSql, verifySql } = buildDropEmptyTable('legacy_items');
    expect(migrationSql).toBe(`LOCK TABLE public."legacy_items" IN ACCESS EXCLUSIVE MODE;
SET LOCAL row_security = off;
DO $guard$
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'DROP_TABLE_REQUIRES_READ_COMMITTED';
  END IF;
  IF EXISTS (SELECT 1 FROM public."legacy_items") THEN
    RAISE EXCEPTION 'DROP_TABLE_NOT_EMPTY';
  END IF;
END;
$guard$;
DROP TABLE public."legacy_items" RESTRICT;
`);
    expect(() => assertMigrationTransactionBoundary(migrationSql)).not.toThrow();
    expect(verifySql).toBe('SELECT \'removed_legacy_items\' AS check_name, to_regclass(\'public."legacy_items"\') IS NULL AS ok;\n');
    expect(buildDropEmptyTable('legacy_items')).toEqual({ migrationSql, verifySql });
  });

  it('quotes keyword table names and accepts PostgreSQL’s 63-byte boundary', () => {
    expect(buildDropEmptyTable('order').migrationSql).toContain('DROP TABLE public."order" RESTRICT;');
    const longest = 'a'.repeat(63);
    expect(buildDropEmptyTable(longest).verifySql).toContain(`removed_${longest}`);
  });

  it.each(['', 'a'.repeat(64), 'schema_migrations', 'runtime_configuration', 'public.legacy_items',
    '"legacy_items"', 'UPPER_CASE', 'legacy_items\n', 'legacy items', 'legacy_items;'])(
    'rejects unsafe or protected names (%j)', table => {
      expect(() => buildDropEmptyTable(table)).toThrow('MIGRATION_DROP_TABLE_INVALID');
    },
  );
});
