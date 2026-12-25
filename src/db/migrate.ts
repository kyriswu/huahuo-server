import { resolve } from 'node:path';
import type pg from 'pg';
import type { AppConfig } from '../config/config.js';
import { poolFor } from '../plugins/dependencies.js';
import { guardedMigrationVersions, isAutomaticReleaseReady, readDatabasePreflight, readReleasePlan } from '../release/plan.js';
import { documentPoolMaintenanceVersion, isDocumentPoolTestMaintenance } from '../release/document-pool-maintenance.js';
import { isRagTestMaintenance } from '../release/rag-test-maintenance.js';
import { isGraphSemanticTestMaintenance, graphSemanticMaintenanceVersion } from '../release/graph-semantic-maintenance.js';
import { isSharedFileTestMaintenance, sharedFileMaintenanceVersion } from '../release/shared-file-maintenance.js';
import { isTaskClosureTestMaintenance, taskClosureMaintenanceVersion } from '../release/task-closure-maintenance.js';
import { assetSourceMaintenanceVersion, isAssetSourceTestMaintenance } from '../release/asset-source-maintenance.js';
import { isHomeCreatedOrderTestMaintenance, homeCreatedOrderMaintenanceVersion } from '../release/home-created-order-maintenance.js';
import { isTestQueueMaintenance, queueMaintenanceVersion, resetTestWorkerQueues } from '../release/queue-maintenance.js';
import { loadMigrationFiles, pendingMigrations, type MigrationHistory } from './migration-files.js';
import { assertDatabaseConditions } from './release-assertions.js';
const pause = (ms: number) => new Promise(r => setTimeout(r, ms));
export class MigrationExecutionError extends Error {
  readonly applied: number[];
  constructor(readonly code: string, readonly failedVersion: number, applied: readonly number[], cause: unknown) {
    super(code, { cause }); this.name = 'MigrationExecutionError'; this.applied = [...applied];
  }
}
async function assertNoPhysicalForeignKeys(client: pg.PoolClient, code: string): Promise<void> {
  const result = await client.query<{ present: boolean }>(`SELECT EXISTS (
    SELECT 1 FROM pg_constraint c JOIN pg_namespace n ON n.oid=c.connamespace
    WHERE c.contype='f' AND n.nspname NOT LIKE 'pg_%'
      AND n.nspname<>'information_schema') AS present`);
  if (result.rows[0]?.present) throw new Error(code);
}
async function readHistory(client: pg.PoolClient): Promise<{ exists: boolean; rows: MigrationHistory[] }> {
  const found = await client.query<{ name: string | null }>("SELECT to_regclass('public.schema_migrations')::text AS name");
  if (!found.rows[0]?.name) return { exists: false, rows: [] };
  return { exists: true, rows: (await client.query<MigrationHistory>('SELECT version,checksum FROM public.schema_migrations ORDER BY version')).rows };
}
async function waitForDatabase(pool: pg.Pool, config: AppConfig) {
  const deadline = Date.now() + config.connectDeadlineMs;
  while (true) {
    try { await pool.query('SELECT 1'); return; }
    catch { if (Date.now() >= deadline) throw new Error('DATABASE_CONNECT_DEADLINE'); await pause(500); }
  }
}
export async function preflightMigrations(config: AppConfig, directory = resolve('migrations')) {
  const files = loadMigrationFiles(directory);
  const pool = poolFor(config); pool.on('error', () => undefined);
  try {
    await waitForDatabase(pool, config);
    const client = await pool.connect();
    try {
      await client.query('BEGIN READ ONLY');
      const history = await readHistory(client);
      const pending = pendingMigrations(files, history.rows);
      await assertNoPhysicalForeignKeys(client, 'DATABASE_FOREIGN_KEYS_FORBIDDEN');
      await client.query('COMMIT');
      return { applied: history.rows.map(row => row.version), pending: pending.map(file => file.version),
        current: history.rows.at(-1)?.version ?? 0, target: files.at(-1)!.version };
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
  } finally { await pool.end(); }
}
export async function migrate(config: AppConfig, directory?: string, options: {
  root?: string; expectedPending?: readonly number[]; maintenance?: boolean;
  beforeMigration?: (name: string, sql: string) => Promise<void>;
} = {}) {
  const { root = process.cwd(), expectedPending, maintenance } = options;
  const files = loadMigrationFiles(directory ?? resolve(root, 'migrations'));
  // Custom migration directories build the historical schema for isolated tests.
  const plan = directory === undefined ? await readReleasePlan(root) : undefined;
  const declared = new Set(plan?.database.migrations.map(name => Number(name.slice(0, 4))));
  const preflight = plan && await readDatabasePreflight(plan, root);
  const guardVersions = new Set(plan && preflight !== undefined ? guardedMigrationVersions(plan) : []);
  const pool = poolFor(config); pool.on('error', () => undefined);
  try {
    await waitForDatabase(pool, config);
    const client = await pool.connect();
    let locked = false;
    try {
      const lockDeadline = Date.now() + config.migrationLockTimeoutMs;
      while (!locked) {
        const result = await client.query<{ locked: boolean }>('SELECT pg_try_advisory_lock(72701, 1) AS locked');
        locked = result.rows[0]?.locked === true;
        if (!locked) { if (Date.now() >= lockDeadline) throw new Error('MIGRATION_LOCK_TIMEOUT'); await pause(100); }
      }
      const history = await readHistory(client);
      const pending = pendingMigrations(files, history.rows);
      const expected = expectedPending?.join(',');
      const membership = plan?.id === '20261210-independent-membership-redemption' && plan.rollout?.mode === 'maintenance'
        && !plan.rollout.pendingPrerequisites?.length && history.rows.length === 27 && expected === '28,29,30';
      const rag = isRagTestMaintenance(plan) && history.rows.length === 45 && expected === '46,47';
      const queues = isTestQueueMaintenance(plan) && history.rows.length === queueMaintenanceVersion - 1
        && expected === String(queueMaintenanceVersion);
      const documentPool = isDocumentPoolTestMaintenance(plan) && history.rows.length === documentPoolMaintenanceVersion - 1
        && expected === String(documentPoolMaintenanceVersion);
      const sharedFiles = isSharedFileTestMaintenance(plan) && history.rows.length === sharedFileMaintenanceVersion - 1
        && expected === String(sharedFileMaintenanceVersion);
      const graphSemantic = isGraphSemanticTestMaintenance(plan) && history.rows.length === graphSemanticMaintenanceVersion - 1
        && expected === String(graphSemanticMaintenanceVersion);
      const taskClosure = isTaskClosureTestMaintenance(plan) && history.rows.length === taskClosureMaintenanceVersion - 1
        && expected === String(taskClosureMaintenanceVersion);
      const homeCreatedOrder = isHomeCreatedOrderTestMaintenance(plan) && history.rows.length === homeCreatedOrderMaintenanceVersion - 1
        && expected === String(homeCreatedOrderMaintenanceVersion);
      const assetSource = isAssetSourceTestMaintenance(plan) && history.rows.length === assetSourceMaintenanceVersion - 1
        && expected === String(assetSourceMaintenanceVersion);
      const maintenanceAllowed = maintenance && config.appEnv === 'test' && !!preflight
        && (membership || rag || queues || documentPool || sharedFiles || graphSemantic || taskClosure || homeCreatedOrder || assetSource);
      if (maintenance && !maintenanceAllowed) throw new Error('RELEASE_MAINTENANCE_NOT_VERIFIED');
      if (plan?.rollout && config.appEnv !== 'development' && history.rows.length
        && pending.some(file => !declared.has(file.version))) {
        throw new Error('RELEASE_UNDECLARED_MIGRATION');
      }
      if (expectedPending && (!plan?.rollout || !(maintenanceAllowed || isAutomaticReleaseReady(plan)) || !history.rows.length
        || pending.length !== expectedPending.length
        || pending.some((file, index) => file.version !== expectedPending[index] || !declared.has(file.version)))) {
        throw new Error('RELEASE_MIGRATIONS_CHANGED');
      }
      // A fresh installation can apply history first. On retries, recheck before
      // the first remaining migration in this plan, under the same migration lock.
      const guardedVersion = pending.find(file => guardVersions.has(file.version))?.version;
      await assertNoPhysicalForeignKeys(client, 'DATABASE_FOREIGN_KEYS_FORBIDDEN');
      // No DDL precedes validation of every historical checksum and version.
      if (!history.exists) await client.query(`CREATE TABLE public.schema_migrations (
        version integer PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`);
      const applied: number[] = [];
      for (const { version, name, sql, checksum } of pending) {
        if (version === guardedVersion && preflight !== undefined) {
          try { await assertDatabaseConditions(client, preflight, config.statementTimeout); }
          catch (error) { throw new MigrationExecutionError('RELEASE_DB_PREFLIGHT_FAILED', version, applied, error); }
        }
        if (options.beforeMigration) await options.beforeMigration(name, sql);
        await client.query('BEGIN');
        try {
          await client.query("SELECT set_config('lock_timeout',$1,true)", [`${config.migrationLockTimeoutMs}ms`]);
          if (maintenanceAllowed) {
            const { rows: [state] } = await client.query<{ stopped: boolean }>(`SELECT NOT EXISTS (
              SELECT 1 FROM pg_stat_activity WHERE datname=current_database()
              AND backend_type='client backend' AND pid<>pg_backend_pid()) AS stopped`);
            if (state?.stopped !== true) throw new Error('RELEASE_MAINTENANCE_WRITERS_ACTIVE');
            if (queues && version === queueMaintenanceVersion) await resetTestWorkerQueues(client, config);
          }
          await client.query(sql);
          await assertNoPhysicalForeignKeys(client, 'MIGRATION_FOREIGN_KEYS_FORBIDDEN');
          await client.query('INSERT INTO public.schema_migrations(version,checksum) VALUES ($1,$2)', [version, checksum]);
          await client.query('COMMIT'); applied.push(version);
        } catch (error) {
          await client.query('ROLLBACK');
          const code = error instanceof Error && ['MIGRATION_FOREIGN_KEYS_FORBIDDEN', 'RELEASE_MAINTENANCE_WRITERS_ACTIVE',
            'TEST_QUEUE_RESET_SCOPE_INVALID', 'TEST_QUEUE_RESET_FAILED'].includes(error.message)
            ? error.message : 'MIGRATION_SQL_FAILED';
          throw new MigrationExecutionError(code, version, applied, error);
        }
      }
      await assertNoPhysicalForeignKeys(client, 'DATABASE_FOREIGN_KEYS_FORBIDDEN');
      return { applied, current: files.at(-1)!.version };
    } finally {
      try { if (locked) await client.query('SELECT pg_advisory_unlock(72701, 1)'); }
      finally { client.release(); }
    }
  } finally { await pool.end(); }
}
