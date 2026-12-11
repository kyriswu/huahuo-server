const tableName = /^[a-z][a-z0-9_]{0,62}$/;

export function canDropEmptyTable(table: string): boolean {
  return typeof table === 'string' && tableName.test(table)
    && table !== 'schema_migrations' && table !== 'runtime_configuration';
}

export function buildDropEmptyTable(table: string): { migrationSql: string; verifySql: string } {
  if (!canDropEmptyTable(table)) throw new Error('MIGRATION_DROP_TABLE_INVALID');

  const qualified = `public."${table}"`;
  return {
    migrationSql: `LOCK TABLE ${qualified} IN ACCESS EXCLUSIVE MODE;
SET LOCAL row_security = off;
DO $guard$
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'DROP_TABLE_REQUIRES_READ_COMMITTED';
  END IF;
  IF EXISTS (SELECT 1 FROM ${qualified}) THEN
    RAISE EXCEPTION 'DROP_TABLE_NOT_EMPTY';
  END IF;
END;
$guard$;
DROP TABLE ${qualified} RESTRICT;
`,
    verifySql: `SELECT 'removed_${table}' AS check_name, to_regclass('${qualified}') IS NULL AS ok;\n`,
  };
}
