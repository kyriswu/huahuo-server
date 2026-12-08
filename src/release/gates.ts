import { access, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type pg from 'pg';
import { loadConfig, type AppConfig, type Env, type Role } from '../config/config.js';
import { loadH5Config, type H5Config } from '../config/h5.js';
import { preflightMigrations } from '../db/migrate.js';
import { createDependencies, isReady, poolFor } from '../plugins/dependencies.js';
import { RuntimeSettings } from '../modules/runtime-settings/service.js';
import { DEFAULT_DRAIN_TIMEOUT_MS, DRAIN_TIMEOUT_KEY, MAX_DRAIN_TIMEOUT_MS, validateValues, type Values } from '../modules/runtime-settings/registry.js';
import { readConfigurationCheck, type ReleasePlan } from './plan.js';

const execute = promisify(execFile);
const fail = (code: string): never => { throw new Error(code); };

export function checkReleaseConfiguration(plan: ReleasePlan, role: Role, env: Env = process.env): AppConfig {
  if (!Object.values(plan.compatibility).every(value => value === true)) fail('RELEASE_PLAN_INCOMPATIBLE');
  return reviewReleaseConfiguration(plan, role, env);
}

/** Read-only candidate inspection is useful even when coordinated deployment is required. */
export function reviewReleaseConfiguration(plan: ReleasePlan, role: Role, env: Env = process.env): AppConfig {
  const config = loadConfig(role, env);
  reviewConfigurationRequirements(plan, role, config.appEnv, env);
  return config;
}

function reviewConfigurationRequirements(plan: ReleasePlan, role: Role | 'h5', appEnv: string, env: Env) {
  if (appEnv === 'production' && plan.smoke !== 'authenticated') fail('RELEASE_AUTHENTICATED_SMOKE_REQUIRED');
  for (const change of plan.configuration.changes) {
    if (change.roles.includes(role) && change.operation !== 'remove' && change.required && !change.hasDefault && !env[change.key]?.trim()) {
      fail('RELEASE_CONFIGURATION_MISSING');
    }
  }
}

/** H5 uses the same plan and value assertions without opening backend dependencies. */
export async function checkH5ReleaseConfiguration(plan: ReleasePlan, env: Env = process.env, root = process.cwd()) {
  let config: H5Config;
  try { config = loadH5Config(env); } catch { return fail('INVALID_CONFIG:H5'); }
  reviewConfigurationRequirements(plan, 'h5', config.appEnv, env);
  const result = await checkReleaseConfigurationAssertions(plan, 'h5', env, root);
  try { await access(resolve(root, 'dist/h5-ui/index.html')); } catch { fail('RELEASE_H5_ASSETS_MISSING'); }
  return result;
}

/** Runs inside each candidate role with its actual injected ENV, before writes. */
export async function checkReleaseConfigurationAssertions(plan: ReleasePlan, role: Role | 'h5', env: Env = process.env, root = process.cwd()) {
  if (!plan.configuration.verifyFile) return { checkCount: 0 };
  try {
    await readConfigurationCheck(plan, root);
    await execute(process.execPath, [resolve(root, plan.configuration.verifyFile)], {
      cwd: root, env: { ...env, SERVICE_ROLE: role }, timeout: 5000, killSignal: 'SIGKILL', maxBuffer: 16384,
    });
  } catch { fail('RELEASE_CONFIGURATION_ASSERTION_FAILED'); }
  return { checkCount: 1 };
}

export async function checkReleaseHistory(config: AppConfig, plan: ReleasePlan, root = process.cwd()) {
  const history = await preflightMigrations(config, resolve(root, 'migrations'));
  // Initial provisioning is a separate, explicitly targeted operation. A release
  // must not silently initialize an unexpected empty database.
  if (history.current === 0) fail('RELEASE_DATABASE_NOT_INITIALIZED');
  const declared = new Set(plan.database.migrations.map(file => Number(file.slice(0, 4))));
  if (history.pending.some(version => !declared.has(version))) fail('RELEASE_UNDECLARED_MIGRATION');
  const pool = poolFor(config); pool.on('error', () => undefined);
  try {
    const { rows } = await pool.query<{ values: Values }>('SELECT "values" FROM public.runtime_configuration WHERE singleton=true');
    const values = rows[0]?.values;
    if (!values) return fail('RELEASE_DRAIN_POLICY_INVALID');
    const drainTimeoutMs = Number(validateValues(values, config)[DRAIN_TIMEOUT_KEY]);
    if (!Number.isSafeInteger(drainTimeoutMs) || drainTimeoutMs < DEFAULT_DRAIN_TIMEOUT_MS
      || drainTimeoutMs > MAX_DRAIN_TIMEOUT_MS) return fail('RELEASE_DRAIN_POLICY_INVALID');
    return { ...history, drainTimeoutMs };
  } finally { await pool.end(); }
}

/** One prepared SELECT in a read-only transaction; false/empty assertions fail. */
export async function runDatabaseAssertions(config: AppConfig, sql: string): Promise<number> {
  if (!sql.trim() || Buffer.byteLength(sql) > 128 * 1024) fail('RELEASE_DB_ASSERTIONS_INVALID');
  const pool = poolFor(config); pool.on('error', () => undefined);
  try {
    const client = await pool.connect();
    try {
      await client.query('BEGIN READ ONLY');
      await client.query("SELECT set_config('statement_timeout', $1, true), set_config('lock_timeout', '3000', true)", [String(Math.min(config.statementTimeout, 30000))]);
      // A named prepared query forces the extended protocol: PostgreSQL rejects
      // a second statement, including COMMIT followed by a write.
      const result = await client.query<{ check_name: string; ok: boolean }>({ name: 'release-assertions', text: sql });
      if (result.command !== 'SELECT' || result.rows.length < 1 || result.rows.length > 200
        || result.fields.length !== 2 || result.fields[0]?.name !== 'check_name' || result.fields[1]?.name !== 'ok'
        || result.rows.some(row => typeof row.check_name !== 'string' || !/^[a-z][a-z0-9_]{0,79}$/.test(row.check_name) || row.ok !== true)
        || new Set(result.rows.map(row => row.check_name)).size !== result.rows.length) fail('RELEASE_DB_ASSERTION_FAILED');
      return result.rows.length;
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
  } catch (error) {
    if (error instanceof Error && /^RELEASE_DB_[A-Z_]+$/.test(error.message)) throw error;
    return fail('RELEASE_DB_VERIFICATION_FAILED');
  } finally { await pool.end(); }
}

export async function verifyReleaseDatabase(config: AppConfig, plan: ReleasePlan, root = process.cwd()) {
  const history = await checkReleaseHistory(config, plan, root);
  if (history.pending.length) fail('RELEASE_MIGRATIONS_PENDING');
  let assertionCount = await runDatabaseAssertions(config, `SELECT 'no_physical_foreign_keys' AS check_name,
    NOT EXISTS (SELECT 1 FROM pg_constraint c JOIN pg_namespace n ON n.oid=c.connamespace
      WHERE c.contype='f' AND n.nspname NOT LIKE 'pg_%' AND n.nspname<>'information_schema') AS ok`);
  if (plan.database.verifySql) assertionCount += await runDatabaseAssertions(config, await readFile(resolve(root, plan.database.verifySql), 'utf8'));
  return { assertionCount, current: history.current };
}

export async function checkReleaseRuntime(config: AppConfig, root = process.cwd()) {
  if (config.role === 'migrate') fail('RELEASE_RUNTIME_ROLE_REQUIRED');
  const dependencies = createDependencies(config, resolve(root, 'migrations'));
  try {
    let ready = false;
    for (let attempt = 0; attempt < 8; attempt++) {
      if (isReady(await dependencies.check())) { ready = true; break; }
      await new Promise(done => setTimeout(done, 250));
    }
    if (!ready) fail('RELEASE_RUNTIME_NOT_READY');
    const state = await new RuntimeSettings(dependencies.pool as pg.Pool, config).load();
    return { drainTimeoutMs: Number(state.values['deployment.drainTimeoutMs']) };
  } finally { await dependencies.close(); }
}

export async function checkReleaseExternal(plan: ReleasePlan, root = process.cwd()) {
  for (const checkFile of new Set(plan.dependencies.map(dependency => dependency.checkFile))) {
    try {
      // These are reviewed repository files, not URLs or commands supplied at
      // dispatch time. Output is captured and never forwarded with credentials.
      await execute(process.execPath, [resolve(root, checkFile)], { cwd: root, env: process.env,
        timeout: 20000, killSignal: 'SIGKILL', maxBuffer: 65536 });
    } catch { fail('RELEASE_EXTERNAL_CHECK_FAILED'); }
  }
  return { checkCount: plan.dependencies.length };
}
