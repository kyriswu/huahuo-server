import { loadConfig } from './dist/config/config.js';
import { migrate, MigrationExecutionError } from './dist/db/migrate.js';
import { poolFor } from './dist/plugins/dependencies.js';

const runtimeGrants = "__HUAHUO_RUNTIME_GRANTS_SQL__";
let result;

try {
  const config = loadConfig('migrate');
  const login = decodeURIComponent(new URL(config.databaseUrl).username);
  if (config.appEnv !== '__HUAHUO_RELEASE_ENVIRONMENT__' || login !== 'huahuo_migrator') {
    throw new Error('RELEASE_MIGRATION_ACCOUNT_INVALID');
  }

  const args = process.argv.slice(1);
  let expectedPending;
  const maintenance = args[1] === 'maintenance';
  if (maintenance && config.appEnv !== 'test') throw new Error('RELEASE_MAINTENANCE_NOT_VERIFIED');
  if (args.length) {
    expectedPending = JSON.parse(args[0]);
    if (args.length !== (maintenance ? 2 : 1) || !Array.isArray(expectedPending) || expectedPending.some((version, index) =>
      !Number.isInteger(version) || version < 2 || version > 9999 || (index > 0 && version !== expectedPending[index - 1] + 1))) {
      throw new Error('RELEASE_MIGRATIONS_CHANGED');
    }
  }
  result = await migrate(config, undefined, { expectedPending, maintenance });
  const pool = poolFor(config);
  try {
    await pool.query(runtimeGrants);
  } catch {
    throw new Error('RELEASE_RUNTIME_GRANTS_FAILED');
  } finally {
    await pool.end();
  }
  console.log(JSON.stringify({ service: 'migrate', ...result, status: 'complete' }));
} catch (error) {
  const code = error instanceof Error && /^[A-Z_:]+$/.test(error.message)
    ? error.message : 'MIGRATION_FAILED';
  console.error(JSON.stringify({
    service: 'migrate',
    code,
    ...(error instanceof MigrationExecutionError
      ? { failedVersion: error.failedVersion, applied: error.applied }
      : result ? { applied: result.applied } : {}),
  }));
  process.exitCode = 1;
}
