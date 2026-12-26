import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { isAutomaticReleaseReady, readReleasePlan } from '../release/plan.js';
import { assertGuardedDrops, guardedDropTargets, readSchema, schemaChanges } from '../release/schema-changes.js';
import { loadConfig } from '../config/config.js';
import { createDependencies, poolFor } from '../plugins/dependencies.js';
import { migrate, preflightMigrations } from '../db/migrate.js';
import { verifyReleaseDatabase } from '../release/gates.js';

// Called only by the owned ephemeral PG/Redis runner, before the business suite.
// This exercises the declared SQL upgrade or the one-time fresh installation.
// It does not exercise an old application binary or production data distributions.
const execute = promisify(execFile);
let directory: string | undefined;
try {
  const url = new URL(process.env.TEST_DATABASE_MIGRATION_URL ?? '');
  if (url.protocol !== 'postgresql:' || url.username !== 'huahuo_migrator'
    || url.hostname !== '127.0.0.1' || !url.port || url.search || url.hash
    || !/^\/huahuo_test_[a-f0-9]{32}$/.test(url.pathname) || process.env.APP_ENV !== 'test') {
    throw new Error('RELEASE_REHEARSAL_ISOLATED_DATABASE_REQUIRED');
  }
  const plan = await readReleasePlan();
  const config = loadConfig('migrate', { DATABASE_URL: url.href, APP_ENV: 'test' });
  const pool = poolFor(config);
  try {
    const empty = await pool.query<{ empty: boolean }>(`SELECT NOT EXISTS (
      SELECT 1 FROM pg_class WHERE relnamespace='public'::regnamespace
      UNION ALL SELECT 1 FROM pg_proc WHERE pronamespace='public'::regnamespace
      UNION ALL SELECT 1 FROM pg_type WHERE typnamespace='public'::regnamespace
      UNION ALL SELECT 1 FROM pg_namespace
        WHERE nspname NOT IN ('public','information_schema') AND left(nspname,3)<>'pg_'
    ) AS empty`);
    if (empty.rows[0]?.empty !== true) throw new Error('RELEASE_REHEARSAL_EMPTY_DATABASE_REQUIRED');
  } finally { await pool.end(); }
  let baseVersion = 0;
  if (plan.database.bootstrap !== 'fresh-only') {
    directory = await mkdtemp(join(tmpdir(), 'huahuo-release-baseline-'));
    const listing = await execute('git', ['ls-tree', '-r', '--name-only', plan.baseRevision, '--', 'migrations'], { timeout: 10000 });
    for (const path of listing.stdout.trim().split('\n')) {
      if (!/^migrations\/[0-9]{4}_[a-z0-9_]+\.sql$/.test(path)) throw new Error('RELEASE_REHEARSAL_BASE_INVALID');
      const blob = await execute('git', ['show', `${plan.baseRevision}:${path}`], { timeout: 10000, maxBuffer: 4 * 1024 * 1024, encoding: 'buffer' });
      await writeFile(join(directory, path.slice('migrations/'.length)), blob.stdout, { flag: 'wx' });
    }
    baseVersion = (await migrate(config, directory)).current;
  }
  const before = await preflightMigrations(config);
  const expected = plan.database.migrations.map(file => Number(file.slice(0, 4))).sort((a, b) => a - b);
  if (before.current !== baseVersion || JSON.stringify(before.pending) !== JSON.stringify(expected)) {
    throw new Error('RELEASE_REHEARSAL_PLAN_MISMATCH');
  }
  const automatic = plan.rollout && isAutomaticReleaseReady(plan);
  const schemaPool = poolFor(config);
  const guarded = new Set<string>();
  const snapshot = async () => {
    const schemaBefore = await readSchema(schemaPool);
    const targetFor = guardedDropTargets(schemaBefore);
    const beforeMigration = async (name: string, sql: string) => {
      const target = targetFor(sql);
      if (!target || !plan.database.migrations.includes(name)) return;
      // A previous migration may have replaced the original table under the same name.
      const { rows } = await schemaPool.query<{ oid: string | null }>(
        'SELECT to_regclass($1)::oid::text AS oid', [target.name]);
      if (rows[0]?.oid === target.oid) guarded.add(target.oid);
    };
    const upgraded = await migrate(config, undefined, automatic ? { beforeMigration } : {});
    return { upgraded, schemaBefore, schemaAfter: await readSchema(schemaPool) };
  };
  const { upgraded, schemaBefore, schemaAfter } = await snapshot().finally(() => schemaPool.end());
  const changes = schemaChanges(schemaBefore, schemaAfter);
  if (changes.length) {
    console.log(JSON.stringify({ stage: 'schema-changes', changes }));
    if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY,
      `## Schema changes from PostgreSQL rehearsal\n\n${changes.map(change => `    ${JSON.stringify(change)}`).join('\n')}\n`);
    if (automatic) {
      if (!plan.database.compatibilityEvidence) throw new Error('RELEASE_SCHEMA_COMPATIBILITY_EVIDENCE_REQUIRED');
      assertGuardedDrops(schemaBefore, schemaAfter, guarded);
    }
  }
  if (upgraded.current !== before.target || JSON.stringify(upgraded.applied) !== JSON.stringify(expected)) {
    throw new Error('RELEASE_REHEARSAL_PLAN_MISMATCH');
  }
  await verifyReleaseDatabase(config, plan);
  const repeated = await migrate(config);
  if (repeated.applied.length) throw new Error('RELEASE_REHEARSAL_NOT_IDEMPOTENT');
  for (const role of ['API', 'ADMIN', 'WORKER', 'SCHEDULER'] as const) {
    const roleUrl = new URL(process.env[`TEST_DATABASE_${role}_URL`] ?? '');
    if (roleUrl.protocol !== url.protocol || roleUrl.username !== `huahuo_${role.toLowerCase()}`
      || roleUrl.hostname !== url.hostname || roleUrl.port !== url.port || roleUrl.pathname !== url.pathname
      || roleUrl.search || roleUrl.hash) throw new Error('RELEASE_REHEARSAL_TARGET_MISMATCH');
    await verifyReleaseDatabase({ ...config, databaseUrl: roleUrl.href }, plan);
  }
  if (directory) {
    const dependencies = createDependencies({ ...config, role: 'worker',
      databaseUrl: process.env.TEST_DATABASE_WORKER_URL!, redisCacheUrl: process.env.REDIS_CACHE_URL!, redisQueueUrl: process.env.REDIS_QUEUE_URL! }, directory);
    try {
      if (!(await dependencies.check()).schema) throw new Error('RELEASE_REHEARSAL_OLD_SCHEMA_NOT_READY');
    } finally { await dependencies.close(); }
  }
  const stage = plan.database.bootstrap === 'fresh-only' ? 'isolated-fresh-install' : 'isolated-upgrade';
  console.log(JSON.stringify({ status: 'passed', stage, baseVersion,
    candidateVersion: upgraded.current, applied: upgraded.applied, replayApplied: repeated.applied }));
} catch (error) {
  const code = error instanceof Error && /^(?:RELEASE_|MIGRATION_|DATABASE_)[A-Z_]+$/.test(error.message)
    ? error.message : 'RELEASE_REHEARSAL_FAILED';
  console.error(JSON.stringify({ status: 'failed', code }));
  process.exitCode = 1;
  if (code === 'RELEASE_DROP_TABLE_GUARD_REQUIRED') {
    const help = 'Generate a guarded migration for each retired table with `pnpm db:generate <name> --drop-empty-table <table>`.';
    console.error(help);
    if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, `\n${help}\n`);
  }
} finally { if (directory) await rm(directory, { recursive: true, force: true }); }
