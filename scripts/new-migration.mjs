import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadMigrationFiles } from '../src/db/migration-files.ts';
import { buildDropEmptyTable } from '../src/release/drop-empty-table.ts';

export function generateMigration(name, directory = resolve('migrations'), dropEmptyTable) {
  if (typeof name !== 'string' || !/^[a-z][a-z0-9_]{2,64}$/.test(name)) throw new Error('MIGRATION_NAME_INVALID');
  const files = loadMigrationFiles(directory);
  const next = files.at(-1).version + 1;
  if (next > 9999) throw new Error('MIGRATION_VERSION_EXHAUSTED');
  const filename = `${String(next).padStart(4, '0')}_${name}.sql`;
  const sql = dropEmptyTable === undefined
    ? `-- Fill in SQL and remove the draft marker after review. Never edit an applied file.
-- Purpose / old-version compatibility:
-- Data changes: none, bounded inline (explain size/lock/time), or separate job:
-- Failure/retry: one file is one transaction; do not add BEGIN/COMMIT/ROLLBACK.
-- Include needed ordinary indexes and role grants; no physical foreign keys.
-- Add this filename and read-only verify-db.sql to scripts/release/plan.json.
-- Rehearse against the deployed baseline, including old and candidate code.
`
    : buildDropEmptyTable(dropEmptyTable).migrationSql;
  writeFileSync(resolve(directory, filename), `-- HUAHUO_MIGRATION_DRAFT\n${sql}`, { flag: 'wx' });
  return filename;
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const args = process.argv.slice(2);
    const [name, flag, table] = args;
    if (args.length !== 1 && (args.length !== 3 || flag !== '--drop-empty-table' || table.startsWith('--'))) {
      throw new Error('MIGRATION_NAME_INVALID');
    }
    console.log('migrations/' + generateMigration(name, undefined, table));
    if (table !== undefined) console.error(buildDropEmptyTable(table).verifySql.trimEnd());
  } catch (error) {
    console.error(error instanceof Error && /^MIGRATION_[A-Z_]+$/.test(error.message) ? error.message : 'MIGRATION_GENERATION_FAILED');
    process.exitCode = 1;
  }
}
