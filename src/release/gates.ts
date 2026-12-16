import { resolve } from 'node:path';
import { readFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type pg from 'pg';
import { loadConfig, type AppConfig, type Env, type Role } from '../config/config.js';
import { preflightMigrations } from '../db/migrate.js';
import { assertDatabaseConditions, validateAssertionSql } from '../db/release-assertions.js';
import { createDependencies, isReady, poolFor } from '../plugins/dependencies.js';
import { RuntimeSettings } from '../modules/runtime-settings/service.js';
import { ASSET_OUTLINE_COLLECTION } from '../modules/asset-graph/matcher.js';
import { hasReadableMilvusCollection } from '../integrations/search-index/milvus.js';
import { DEFAULT_DRAIN_TIMEOUT_MS, DRAIN_TIMEOUT_KEY, MAX_DRAIN_TIMEOUT_MS, validateValues, type Values } from '../modules/runtime-settings/registry.js';
import { guardedMigrationVersions, isAutomaticReleaseReady, readConfigurationCheck, readDatabasePreflight, type ReleasePlan } from './plan.js';
import { isTestQueueMaintenance, queueMaintenanceVersion, testQueueBaselineSettings } from './queue-maintenance.js';

const execute = promisify(execFile);
const fail = (code: string): never => { throw new Error(code); };

export function checkReleaseConfiguration(plan: ReleasePlan, role: Role, env: Env = process.env): AppConfig {
  if (!isAutomaticReleaseReady(plan)) fail('RELEASE_PLAN_INCOMPATIBLE');
  return reviewReleaseConfiguration(plan, role, env);
}

/** Read-only candidate inspection is useful even when coordinated deployment is required. */
export function reviewReleaseConfiguration(plan: ReleasePlan, role: Role, env: Env = process.env): AppConfig {
  const config = loadConfig(role, env);
  if (config.appEnv === 'production' && plan.smoke !== 'authenticated') fail('RELEASE_AUTHENTICATED_SMOKE_REQUIRED');
  for (const change of plan.configuration.changes) {
    if (change.roles.includes(role) && change.operation !== 'remove' && change.required && !change.hasDefault && !env[change.key]?.trim()) {
      fail('RELEASE_CONFIGURATION_MISSING');
    }
  }
  return config;
}

/** Runs inside each candidate role with its actual injected ENV, before writes. */
export async function checkReleaseConfigurationAssertions(plan: ReleasePlan, role: Role, env: Env = process.env, root = process.cwd()) {
  if (!plan.configuration.verifyFile) return { checkCount: 0 };
  try {
    await readConfigurationCheck(plan, root);
    await execute(process.execPath, [resolve(root, plan.configuration.verifyFile)], {
      cwd: root, env: { ...env, SERVICE_ROLE: role }, timeout: 5000, killSignal: 'SIGKILL', maxBuffer: 16384,
    });
  } catch { fail('RELEASE_CONFIGURATION_ASSERTION_FAILED'); }
  return { checkCount: 1 };
}

export async function checkReleaseAssetOutlines(config: AppConfig): Promise<number> {
  if (config.role !== 'worker' || !config.assetGraphEnabled || !config.assetGraphCompute
    || !config.workerQueues.includes('generation')) return 0;
  const exists = await hasReadableMilvusCollection(config.milvus, ASSET_OUTLINE_COLLECTION)
    .catch(() => fail('RELEASE_ASSET_OUTLINES_UNAVAILABLE'));
  if (!exists) fail('RELEASE_ASSET_OUTLINES_MISSING');
  return 1;
}

export async function checkReleaseHistory(config: AppConfig, plan: ReleasePlan, root = process.cwd(), verifyPreflight = true) {
  const history = await preflightMigrations(config, resolve(root, 'migrations'));
  // Initial provisioning is a separate, explicitly targeted operation. A release
  // must not silently initialize an unexpected empty database.
  if (history.current === 0) fail('RELEASE_DATABASE_NOT_INITIALIZED');
  const declared = new Set(plan.database.migrations.map(file => Number(file.slice(0, 4))));
  if (history.pending.some(version => !declared.has(version))) fail('RELEASE_UNDECLARED_MIGRATION');
  if (verifyPreflight && plan.database.preflightSql && guardedMigrationVersions(plan).some(version => history.pending.includes(version))) {
    try {
      const sql = await readDatabasePreflight(plan, root);
      if (sql === undefined) throw new Error('RELEASE_DB_PREFLIGHT_FAILED');
      await runDatabaseAssertions(config, sql);
    }
    catch { fail('RELEASE_DB_PREFLIGHT_FAILED'); }
  }
  const pool = poolFor(config); pool.on('error', () => undefined);
  try {
    const { rows } = await pool.query<{ values: Values }>('SELECT "values" FROM public.runtime_configuration WHERE singleton=true');
    const values = rows[0]?.values;
    if (!values) return fail('RELEASE_DRAIN_POLICY_INVALID');
    const awaitingQueueMigration = config.appEnv === 'test' && isTestQueueMaintenance(plan)
      && history.current === queueMaintenanceVersion - 1 && history.pending.includes(queueMaintenanceVersion);
    const settings = awaitingQueueMigration ? testQueueBaselineSettings(values) : values;
    const drainTimeoutMs = Number(validateValues(settings, config)[DRAIN_TIMEOUT_KEY]);
    if (!Number.isSafeInteger(drainTimeoutMs) || drainTimeoutMs < DEFAULT_DRAIN_TIMEOUT_MS
      || drainTimeoutMs > MAX_DRAIN_TIMEOUT_MS) return fail('RELEASE_DRAIN_POLICY_INVALID');
    return { ...history, drainTimeoutMs };
  } finally { await pool.end(); }
}

/** One prepared SELECT in a read-only transaction; false/empty assertions fail. */
export async function runDatabaseAssertions(config: AppConfig, sql: string): Promise<number> {
  validateAssertionSql(sql);
  const pool = poolFor(config); pool.on('error', () => undefined);
  try {
    const client = await pool.connect();
    try { return await assertDatabaseConditions(client, sql, config.statementTimeout); }
    finally { client.release(); }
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
