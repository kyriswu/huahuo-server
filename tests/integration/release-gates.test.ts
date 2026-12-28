import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { loadTestConfig as loadConfig } from '../sms-fixture.js';
import { migrate, preflightMigrations } from '../../src/db/migrate.js';
import { poolFor } from '../../src/plugins/dependencies.js';
import { checkReleaseHistory, runDatabaseAssertions, verifyReleaseDatabase } from '../../src/release/gates.js';
import { readReleasePlan, type ReleasePlan } from '../../src/release/plan.js';
import { buildDropEmptyTable } from '../../src/release/drop-empty-table.js';
import { loadMigrationFiles } from '../../src/db/migration-files.js';

const migrationUrl = process.env.TEST_DATABASE_MIGRATION_URL;
const apiUrl = process.env.TEST_DATABASE_API_URL;
if (!migrationUrl || !apiUrl || !/^huahuo_test_[a-z0-9_]+$/.test(new URL(migrationUrl).pathname.slice(1))
  || !['127.0.0.1', 'localhost'].includes(new URL(migrationUrl).hostname)
  || new URL(apiUrl).host !== new URL(migrationUrl).host || new URL(apiUrl).pathname !== new URL(migrationUrl).pathname) {
  throw new Error('REAL_ISOLATED_TEST_DATABASE_REQUIRED: run scripts/integration.mjs');
}
const migrator = loadConfig('migrate', { DATABASE_URL: migrationUrl, APP_ENV: 'test' });
// The database role comes from this URL. No production credentials or .env file.
const applicationRole = { ...migrator, role: 'api-server' as const, databaseUrl: apiUrl };
const pool = poolFor(migrator);
const suffix = randomBytes(8).toString('hex');
const table = `release_gate_probe_${suffix}`;
const historyBackup = `release_gate_history_${suffix}`;
const files = loadMigrationFiles(), current = files.at(-1)!.version, next = current + 1;
const expectedHistory = files.map(file => ({ version: file.version }));
let directory: string;
let plan: ReleasePlan;
async function loadFixture(): Promise<ReleasePlan> {
  await writeFile(join(directory, 'scripts/release/plan.json'), JSON.stringify(plan));
  return readReleasePlan(directory);
}

describe('release database gates on real isolated PostgreSQL', () => {
  beforeAll(async () => {
    await migrate(migrator);
    directory = await mkdtemp(join(tmpdir(), 'huahuo-release-gate-pg-'));
    await mkdir(join(directory, 'migrations'));
    await mkdir(join(directory, 'scripts/release/changes/gate-test'), { recursive: true });
    for (const file of files) await writeFile(join(directory, 'migrations', file.name), file.sql);
    plan = { version: 1, id: 'gate-test', baseRevision: '1'.repeat(40), services: ['api-server', 'worker', 'scheduler', 'admin'],
      database: { migrations: [], verifySql: null, dataChange: { mode: 'none', reason: '' } },
      configuration: { mode: 'reuse', changes: [], reviewedFiles: [] }, dependencies: [],
      backfill: { required: false, reference: null }, compatibility: { database: true, api: true, tasks: true, configuration: true }, smoke: 'authenticated' };
    await pool.query(`CREATE TABLE public.${table}(id integer PRIMARY KEY, value integer NOT NULL)`);
    await pool.query(`INSERT INTO public.${table} VALUES(1,7)`);
    await pool.query(`GRANT SELECT ON public.${table} TO huahuo_api`);
  }, 20000);
  afterAll(async () => {
    try { await pool.query(`DROP TABLE IF EXISTS public.${table}`); }
    finally { await pool.end(); if (directory) await rm(directory, { recursive: true, force: true }); }
  });

  it('grants the Worker the migrated session columns without exposing the access hash', async () => {
    const databaseUrl = process.env.TEST_DATABASE_WORKER_URL;
    const target = databaseUrl && new URL(databaseUrl);
    const isolated = new URL(migrationUrl!);
    if (!databaseUrl || !target || target.host !== isolated.host || target.pathname !== isolated.pathname
      || target.username !== 'huahuo_worker') throw new Error('REAL_ISOLATED_TEST_RUNTIME_ROLE_REQUIRED');
    const worker = poolFor({ ...migrator, databaseUrl });
    try {
      const result = await worker.query('SELECT id, user_id, revoked_at, expires_at, access_expires_at FROM public.user_sessions LIMIT 0');
      expect(result.fields.map(field => field.name)).toHaveLength(5);
      await expect(worker.query('SELECT access_hash FROM public.user_sessions LIMIT 0')).rejects.toMatchObject({ code: '42501' });
    } finally { await worker.end(); }
  });

  it('accepts named true assertions from one real SELECT', async () => {
    await expect(runDatabaseAssertions(migrator, "SELECT 'first_check' AS check_name,true AS ok UNION ALL SELECT 'second_check',true")).resolves.toBe(2);
  });
  it.each([
    ["SELECT 'false_check' AS check_name,false AS ok"],
    ["SELECT 'empty_check' AS check_name,true AS ok WHERE false"],
    ["SELECT 'null_result' AS check_name,NULL::boolean AS ok"],
    ["SELECT 'string_result' AS check_name,'true'::text AS ok"],
    ["SELECT NULL::text AS check_name,true AS ok"],
    ["SELECT true AS check_name,true AS ok"],
    ["SELECT 'duplicate' AS check_name,true AS ok UNION ALL SELECT 'duplicate',true"],
    ["SELECT 'wrong_columns' AS name,true AS ok"],
    ["SELECT 'extra_column' AS check_name,true AS ok,1 AS extra"],
    ["SELECT 'check_'||n AS check_name,true AS ok FROM generate_series(1,201) n"],
  ])('rejects false, empty or invalid assertion results: %s', async sql => {
    await expect(runDatabaseAssertions(migrator, sql)).rejects.toThrow('RELEASE_DB_ASSERTION_FAILED');
  });
  it('rejects writes even when using the migration account and leaves fixture data intact', async () => {
    await expect(runDatabaseAssertions(migrator, `UPDATE public.${table} SET value=99 RETURNING 'write' AS check_name,true AS ok`)).rejects.toThrow('RELEASE_DB_VERIFICATION_FAILED');
    expect((await pool.query(`SELECT value FROM public.${table} WHERE id=1`)).rows[0]?.value).toBe(7);
  });
  it('rejects COMMIT followed by UPDATE as one prepared query, preventing a read-only escape', async () => {
    await expect(runDatabaseAssertions(migrator, `COMMIT; UPDATE public.${table} SET value=99; SELECT 'escaped' AS check_name,true AS ok`)).rejects.toThrow('RELEASE_DB_VERIFICATION_FAILED');
    expect((await pool.query(`SELECT value FROM public.${table} WHERE id=1`)).rows[0]?.value).toBe(7);
  });
  it('bounds a slow assertion with PostgreSQL statement_timeout and still accepts the next query', async () => {
    const started = Date.now();
    await expect(runDatabaseAssertions({ ...migrator, statementTimeout: 100 }, "SELECT 'slow' AS check_name,true AS ok FROM pg_sleep(2)")).rejects.toThrow('RELEASE_DB_VERIFICATION_FAILED');
    expect(Date.now() - started).toBeLessThan(3000);
    await expect(runDatabaseAssertions(migrator, "SELECT 'after_timeout' AS check_name,true AS ok")).resolves.toBe(1);
  });
  it('detects missing application-role permissions instead of relying on a privileged migration account', async () => {
    const sql = `SELECT 'fixture_read' AS check_name,count(*)=1 AS ok FROM public.${table}`;
    await expect(runDatabaseAssertions(migrator, sql)).resolves.toBe(1);
    await expect(runDatabaseAssertions(applicationRole, sql)).resolves.toBe(1);
    await pool.query(`REVOKE SELECT ON public.${table} FROM huahuo_api`);
    try {
      await expect(runDatabaseAssertions(migrator, sql)).resolves.toBe(1);
      await expect(runDatabaseAssertions(applicationRole, sql)).rejects.toThrow('RELEASE_DB_VERIFICATION_FAILED');
    } finally { await pool.query(`GRANT SELECT ON public.${table} TO huahuo_api`); }
  });
  it('checks both explicit ASR grants and the connected account’s effective permissions', async () => {
    const sql = await readFile('scripts/release/changes/20261125-funasr-transcription-local/verify-db.sql', 'utf8');
    const checks = await runDatabaseAssertions(applicationRole, sql);
    await expect(runDatabaseAssertions(migrator, sql)).resolves.toBe(checks);
    await pool.query('GRANT DELETE ON public.funasr_jobs TO PUBLIC');
    try {
      await expect(runDatabaseAssertions(applicationRole, sql)).rejects.toThrow('RELEASE_DB_ASSERTION_FAILED');
    } finally { await pool.query('REVOKE DELETE ON public.funasr_jobs FROM PUBLIC'); }
    await expect(runDatabaseAssertions(applicationRole, sql)).resolves.toBe(checks);
  });
  it('checks dedicated CPU pool grants for the ordinary local runtime roles', async () => {
    const sql = await readFile('scripts/release/changes/20261221-document-independent-scale-in/verify-db.sql', 'utf8');
    const count = await runDatabaseAssertions(migrator, sql);
    for (const role of ['API', 'ADMIN', 'WORKER', 'SCHEDULER']) {
      const databaseUrl = process.env[`TEST_DATABASE_${role}_URL`];
      const runtimeUrl = databaseUrl && new URL(databaseUrl);
      if (!runtimeUrl || runtimeUrl.host !== new URL(migrationUrl!).host || runtimeUrl.pathname !== new URL(migrationUrl!).pathname
        || runtimeUrl.username !== `huahuo_${role.toLowerCase()}`) throw new Error('REAL_ISOLATED_TEST_RUNTIME_ROLE_REQUIRED');
      await expect(runDatabaseAssertions({ ...migrator, databaseUrl }, sql)).resolves.toBe(count);
    }
  });
  const ownedRun = /^\/huahuo_test_([0-9a-f]{32})$/.exec(new URL(migrationUrl!).pathname)?.[1];
  it.skipIf(!ownedRun)('checks immutable default asset grants when an RDS administrator inherits write access', async () => {
    const sql = await readFile('scripts/release/changes/20261220-default-content-assets/verify-db.sql', 'utf8');
    const ossSql = await readFile('scripts/release/changes/20261228-default-asset-oss/verify-db.sql', 'utf8');
    const count = await runDatabaseAssertions(migrator, sql);
    for (const role of ['API', 'ADMIN', 'WORKER', 'SCHEDULER']) {
      const databaseUrl = process.env[`TEST_DATABASE_${role}_URL`];
      const runtimeUrl = databaseUrl && new URL(databaseUrl);
      if (!databaseUrl || !runtimeUrl || runtimeUrl.host !== new URL(migrationUrl!).host || runtimeUrl.pathname !== new URL(migrationUrl!).pathname
        || runtimeUrl.username !== `huahuo_${role.toLowerCase()}`) throw new Error('REAL_ISOLATED_TEST_RUNTIME_ROLE_REQUIRED');
      await expect(runDatabaseAssertions({ ...migrator, databaseUrl }, sql)).resolves.toBe(count);
    }
    const root = await realpath(process.cwd());
    const container = `huahuo-test-postgres-${ownedRun}`;
    const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8', timeout: 10000 });
    expect(docker('inspect', '--format', '{{index .Config.Labels "huahuo.test.owner"}}', container).trim()).toBe(root);
    expect(docker('inspect', '--format', '{{index .Config.Labels "huahuo.test.purpose"}}', container).trim()).toBe('integration');
    const psql = (command: string) => docker('exec', container, 'psql', '-v', 'ON_ERROR_STOP=1',
      '--username', 'huahuo_bootstrap', '--dbname', `huahuo_test_${ownedRun}`, '-c', command);
    psql('GRANT pg_write_all_data TO huahuo_admin');
    try {
      const inherited = await pool.query("SELECT has_table_privilege('huahuo_admin','public.default_content_asset_versions','DELETE') AS ok");
      expect(inherited.rows[0]?.ok).toBe(true);
      await expect(runDatabaseAssertions(applicationRole, sql)).resolves.toBe(count);
      await expect(runDatabaseAssertions(applicationRole, ossSql)).resolves.toBeGreaterThan(count);
      await pool.query('GRANT UPDATE ON public.default_content_asset_files TO huahuo_admin');
      try {
        await expect(runDatabaseAssertions(applicationRole, ossSql)).rejects.toThrow('RELEASE_DB_ASSERTION_FAILED');
      } finally { await pool.query('REVOKE UPDATE ON public.default_content_asset_files FROM huahuo_admin'); }
      await pool.query('GRANT DELETE ON public.default_content_asset_versions TO huahuo_admin');
      try {
        await expect(runDatabaseAssertions(applicationRole, sql)).rejects.toThrow('RELEASE_DB_ASSERTION_FAILED');
      } finally { await pool.query('REVOKE DELETE ON public.default_content_asset_versions FROM huahuo_admin'); }
    } finally { psql('REVOKE pg_write_all_data FROM huahuo_admin'); }
  });
  it('preserves the grant relation, an issued record and its API ACL during the rename', async () => {
    const migration = files.find(file => file.name === '0028_rename_membership_grants.sql')!;
    const grantId = randomUUID();
    const userId = randomUUID();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`ALTER TABLE public.membership_grants RENAME CONSTRAINT membership_grants_pkey TO member_pkey;
        ALTER INDEX public.membership_grants_user_created RENAME TO member_user_created;
        ALTER TABLE public.membership_grants RENAME TO member`);
      await client.query(`INSERT INTO public.member (grant_id, user_id, source_kind, level_code, starts_at, expires_at)
        VALUES ($1, $2, 'recorder_card_redemption', 'pro', now(), now() + interval '7 days')`, [grantId, userId]);
      const { rows: [before] } = await client.query("SELECT 'public.member'::regclass::oid AS relation_oid");

      await client.query(migration.sql);

      const { rows: [after] } = await client.query(`SELECT 'public.membership_grants'::regclass::oid AS relation_oid,
        to_regclass('public.member') IS NULL AS old_name_removed,
        has_table_privilege('huahuo_api', 'public.membership_grants', 'SELECT')
          AND has_table_privilege('huahuo_api', 'public.membership_grants', 'INSERT') AS api_access,
        user_id FROM public.membership_grants WHERE grant_id=$1`, [grantId]);
      expect(after).toEqual({ relation_oid: before.relation_oid, old_name_removed: true, api_access: true, user_id: userId });
    } finally {
      try { await client.query('ROLLBACK'); }
      finally { client.release(); }
    }
  });
  it.skipIf(!ownedRun)('stops before the membership rename when the old code table contains data', async () => {
    const root = await realpath(process.cwd());
    const container = `huahuo-test-postgres-${ownedRun}`;
    const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8', timeout: 10000 });
    expect(docker('inspect', '--format', '{{index .Config.Labels "huahuo.test.owner"}}', container).trim()).toBe(root);
    expect(docker('inspect', '--format', '{{index .Config.Labels "huahuo.test.purpose"}}', container).trim()).toBe('integration');
    const database = `huahuo_test_${ownedRun}_membership`;
    docker('exec', container, 'createdb', '--username', 'huahuo_bootstrap', database);
    docker('exec', '--env', `POSTGRES_DB=${database}`, container, 'sh', '/docker-entrypoint-initdb.d/010-roles.sh');
    const url = new URL(migrationUrl!);
    url.pathname = `/${database}`;
    const config = { ...migrator, databaseUrl: url.href };
    let fixturePool = poolFor(config);
    const candidate = await mkdtemp(join(tmpdir(), 'huahuo-membership-upgrade-'));
    const baseline = join(candidate, 'baseline');
    const preflightSql = 'scripts/release/changes/20261210-independent-membership-redemption/preflight-db.sql';
    try {
      await mkdir(baseline);
      await mkdir(join(candidate, 'migrations'));
      await mkdir(join(candidate, preflightSql, '..'), { recursive: true });
      for (const file of files.filter(file => file.version <= 30)) {
        await writeFile(join(candidate, 'migrations', file.name), file.sql);
        if (file.version <= 27) await writeFile(join(baseline, file.name), file.sql);
      }
      await writeFile(join(candidate, preflightSql), await readFile(preflightSql));
      const fixturePlan = { ...plan, id: '20261210-independent-membership-redemption',
        database: { ...plan.database, migrations: files.filter(file => file.version >= 28 && file.version <= 30).map(file => file.name),
          preflightSql, preflightThrough: '0029_independent_redemption_codes.sql' },
        compatibility: { ...plan.compatibility, database: false, api: false },
        rollout: { mode: 'maintenance', impact: 'Legacy callers use both tables.', steps: 'Pause writes.', recovery: 'Inspect the ledger.' } };
      await writeFile(join(candidate, 'scripts/release/plan.json'), JSON.stringify(fixturePlan));
      await migrate(config, baseline);
      await fixturePool.query("INSERT INTO public.recorder_redemption_codes(device_id, redemption_code) VALUES ('ABCDEF1234','1ABCDEF1234')");
      const grant = randomUUID();
      await fixturePool.query(`INSERT INTO public.member(grant_id,user_id,source_kind,level_code,starts_at,expires_at)
        VALUES ($1,$2,'recorder_card_redemption','pro',now(),now()+interval '1 day')`, [grant, randomUUID()]);
      await expect(migrate(config, undefined, { root: candidate, expectedPending: [28, 29, 30] }))
        .rejects.toThrow('RELEASE_MIGRATIONS_CHANGED');
      const maintenance = { root: candidate, expectedPending: [28, 29, 30], maintenance: true };
      await expect(migrate(config, undefined, maintenance)).rejects.toMatchObject({
        code: 'RELEASE_DB_PREFLIGHT_FAILED', failedVersion: 28, applied: [],
      });
      await expect(preflightMigrations(config, join(candidate, 'migrations')))
        .resolves.toMatchObject({ current: 27, pending: [28, 29, 30] });
      expect((await fixturePool.query("SELECT to_regclass('public.membership_grants') AS name")).rows[0].name).toBeNull();
      expect((await fixturePool.query('SELECT grant_id FROM public.member')).rows).toEqual([{ grant_id: grant }]);

      await fixturePool.query("DELETE FROM public.recorder_redemption_codes WHERE device_id='ABCDEF1234'");
      await expect(migrate(config, undefined, maintenance)).rejects.toMatchObject({
        code: 'RELEASE_MAINTENANCE_WRITERS_ACTIVE', failedVersion: 28, applied: [],
      });
      await fixturePool.end();
      fixturePool = poolFor(config);
      await expect(migrate(config, undefined, maintenance)).resolves.toEqual({ applied: [28, 29, 30], current: 30 });
      expect((await fixturePool.query('SELECT grant_id FROM public.membership_grants')).rows).toEqual([{ grant_id: grant }]);
      await expect(migrate(config, undefined, { root: candidate })).resolves.toEqual({ applied: [], current: 30 });
    } finally {
      await fixturePool.end();
      await rm(candidate, { recursive: true, force: true });
    }
  }, 25000);
  it.skipIf(!ownedRun)('applies the exact RAG maintenance only after the baseline test database drains', async () => {
    const container = `huahuo-test-postgres-${ownedRun}`;
    const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8', timeout: 10000 });
    expect(docker('inspect', '--format', '{{index .Config.Labels "huahuo.test.owner"}}', container).trim()).toBe(await realpath(process.cwd()));
    expect(docker('inspect', '--format', '{{index .Config.Labels "huahuo.test.purpose"}}', container).trim()).toBe('integration');
    const database = `huahuo_test_${ownedRun}_rag_maintenance`;
    docker('exec', container, 'createdb', '--username', 'huahuo_bootstrap', database);
    docker('exec', '--env', `POSTGRES_DB=${database}`, container, 'sh', '/docker-entrypoint-initdb.d/010-roles.sh');
    const url = new URL(migrationUrl!);
    url.pathname = `/${database}`;
    const config = { ...migrator, databaseUrl: url.href };
    // Replay this historical maintenance independently of the active release plan.
    const candidate = await mkdtemp(join(tmpdir(), 'huahuo-rag-maintenance-'));
    const baseline = join(candidate, 'baseline');
    const migrations = join(candidate, 'migrations');
    const id = '20261214-rag-file-version-order';
    const changes = `scripts/release/changes/${id}`;
    const preflightSql = `${changes}/preflight-db.sql`, verifySql = `${changes}/verify-db.sql`;
    try {
      await mkdir(baseline);
      await mkdir(migrations);
      await mkdir(join(candidate, changes), { recursive: true });
      for (const file of files.filter(file => file.version <= 47)) {
        await writeFile(join(migrations, file.name), file.sql);
        if (file.version <= 45) await writeFile(join(baseline, file.name), file.sql);
      }
      for (const path of [preflightSql, verifySql]) await writeFile(join(candidate, path), await readFile(path));
      const fixturePlan = { ...plan, id,
        database: { migrations: ['0046_kb_empty_plan_reason.sql', '0047_rag_file_source_versions.sql'], preflightSql, verifySql,
          dataChange: { mode: 'inline', reason: 'Assign source identities and versions to existing files.' } },
        compatibility: { ...plan.compatibility, database: false, api: true, configuration: true, tasks: true },
        rollout: { mode: 'maintenance', impact: 'File source versions change.', steps: 'Drain writers.', recovery: 'Inspect the ledger.' } };
      await writeFile(join(candidate, 'scripts/release/plan.json'), JSON.stringify(fixturePlan));
      await migrate(config, baseline);
      await expect(preflightMigrations(config, migrations)).resolves.toMatchObject({ current: 45, pending: [46, 47] });
      await expect(migrate(config, undefined, { root: candidate, maintenance: true, expectedPending: [46] }))
        .rejects.toThrow('RELEASE_MAINTENANCE_NOT_VERIFIED');
      const clientPool = poolFor(config);
      const maintenance = { root: candidate, expectedPending: [46, 47], maintenance: true };
      try {
        await clientPool.query('SELECT 1');
        await expect(migrate(config, undefined, maintenance)).rejects.toMatchObject({
          code: 'RELEASE_MAINTENANCE_WRITERS_ACTIVE', failedVersion: 46, applied: [],
        });
        await expect(preflightMigrations(config, migrations)).resolves.toMatchObject({ current: 45, pending: [46, 47] });
      } finally { await clientPool.end(); }
      await expect(migrate(config, undefined, maintenance)).resolves.toEqual({ applied: [46, 47], current: 47 });
      await expect(verifyReleaseDatabase(config, await readReleasePlan(candidate), candidate)).resolves.toMatchObject({ current: 47 });
    } finally { await rm(candidate, { recursive: true, force: true }); }
  }, 25000);
  it.skipIf(!ownedRun)('resets only the old test task queues during the reviewed 0052 migration', async () => {
    const root = await realpath(process.cwd());
    const pgContainer = `huahuo-test-postgres-${ownedRun}`;
    const redisContainer = `huahuo-test-redis-${ownedRun}`;
    const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8', timeout: 10000 });
    for (const container of [pgContainer, redisContainer]) {
      const labels = JSON.parse(docker('inspect', '--format', '{{json .Config.Labels}}', container));
      expect(labels).toMatchObject({ 'huahuo.test.run': ownedRun, 'huahuo.test.owner': root, 'huahuo.test.purpose': 'integration' });
    }
    const redisUrl = new URL(process.env.REDIS_QUEUE_URL!);
    const binding = JSON.parse(docker('inspect', '--format', '{{json (index .NetworkSettings.Ports "6379/tcp")}}', redisContainer));
    expect(binding).toContainEqual({ HostIp: redisUrl.hostname, HostPort: redisUrl.port });

    const database = `huahuo_test_${ownedRun}_queue_reset`;
    docker('exec', pgContainer, 'createdb', '--username', 'huahuo_bootstrap', database);
    docker('exec', '--env', `POSTGRES_DB=${database}`, pgContainer, 'sh', '/docker-entrypoint-initdb.d/010-roles.sh');
    const dbUrl = new URL(migrationUrl!);
    dbUrl.pathname = `/${database}`;
    const config = loadConfig('migrate', { DATABASE_URL: dbUrl.href, APP_ENV: 'test',
      REDIS_KEY_PREFIX: `test-cutover-${ownedRun}`, REDIS_QUEUE_URL: redisUrl.href });
    const candidate = await mkdtemp(join(tmpdir(), 'huahuo-queue-reset-'));
    const baseline = join(candidate, 'baseline'), migrations = join(candidate, 'migrations');
    const id = 'worker-queue-isolation';
    const changes = `scripts/release/changes/${id}`;
    const preflightSql = `${changes}/preflight-db.sql`, verifySql = `${changes}/verify-db.sql`;
    const redis = new Redis(redisUrl.href);
    const old = new Queue('content', { prefix: config.queuePrefix, connection: redis });
    const other = new Queue('content', { prefix: `other-${ownedRun}`, connection: redis });
    const replacement = new Queue('indexing', { prefix: config.queuePrefix, connection: redis });
    const maintenance = { root: candidate, expectedPending: [52], maintenance: true };
    try {
      await mkdir(baseline);
      await mkdir(migrations);
      await mkdir(join(candidate, changes), { recursive: true });
      for (const file of files.filter(file => file.version <= 52)) {
        await writeFile(join(migrations, file.name), file.sql);
        if (file.version <= 51) await writeFile(join(baseline, file.name), file.sql);
      }
      for (const path of [preflightSql, verifySql]) await writeFile(join(candidate, path), await readFile(path));
      const fixturePlan: ReleasePlan = { ...plan, id,
        database: { migrations: ['0052_isolate_worker_queues.sql'], preflightSql, verifySql,
          dataChange: { mode: 'inline', reason: 'Apply the five Worker queues.' } },
        compatibility: { database: false, api: true, tasks: false, configuration: false },
        rollout: { mode: 'maintenance', impact: 'Replace the Worker queues.', steps: 'Drain writers.', recovery: 'Inspect the ledger.' } };
      await writeFile(join(candidate, 'scripts/release/plan.json'), JSON.stringify(fixturePlan));
      await migrate(config, baseline);
      const fixturePool = poolFor(config);
      const task = randomUUID(), user = randomUUID();
      try {
        await fixturePool.query('INSERT INTO users(id) VALUES($1)', [user]);
        await fixturePool.query(`INSERT INTO tasks(id,user_id,workspace_id,kind,queue,state,trace_id)
          VALUES($1,$2,$2,'kb.asset-index','content','queued','queue-reset-fixture')`, [task,user]);
        await fixturePool.query(`UPDATE runtime_configuration SET "values" = "values" || '{"tasks.concurrency.content":6}'::jsonb`);
        await old.add('deliver', {}, { jobId: task });
        await other.add('deliver', {}, { jobId: task });
        await replacement.add('deliver', {}, { jobId: task });
        await expect(checkReleaseHistory(config, await readReleasePlan(candidate), candidate))
          .resolves.toMatchObject({ current: 51, pending: [52] });
        await expect(migrate(config, undefined, maintenance)).rejects.toMatchObject({ code: 'RELEASE_MAINTENANCE_WRITERS_ACTIVE' });
        expect(await old.getJob(task)).toBeDefined();
      } finally { await fixturePool.end(); }
      await expect(migrate({ ...config, appEnv: 'development' }, undefined, maintenance))
        .rejects.toThrow('RELEASE_MAINTENANCE_NOT_VERIFIED');
      await expect(migrate({ ...config, redisQueueUrl: '' }, undefined, maintenance))
        .rejects.toMatchObject({ code: 'TEST_QUEUE_RESET_SCOPE_INVALID' });
      expect(await old.getJob(task)).toBeDefined();
      await expect(migrate(config, undefined, maintenance)).resolves.toEqual({ applied: [52], current: 52 });
      expect(await old.getJob(task)).toBeUndefined();
      expect(await other.getJob(task)).toBeDefined();
      expect(await replacement.getJob(task)).toBeDefined();
      const verifyPool = poolFor(config);
      try {
        const { rows } = await verifyPool.query(`SELECT EXISTS (SELECT FROM users WHERE id=$1) AS kept_user,
          EXISTS (SELECT FROM tasks WHERE id=$2) AS kept_task,
          (SELECT "values" ? 'tasks.concurrency.content' FROM runtime_configuration) AS kept_setting`, [user,task]);
        expect(rows).toEqual([{ kept_user: true, kept_task: false, kept_setting: false }]);
      } finally { await verifyPool.end(); }
      await expect(verifyReleaseDatabase(config, await readReleasePlan(candidate), candidate)).resolves.toMatchObject({ current: 52 });
    } finally {
      await Promise.all([old.close(), other.close(), replacement.close()]);
      redis.disconnect();
      await rm(candidate, { recursive: true, force: true });
    }
  }, 25000);


  it.skipIf(!ownedRun)('publishes shared file metadata only during the exact drained 0065 test maintenance', async () => {
    const container = 'huahuo-test-postgres-' + ownedRun;
    const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8', timeout: 10000 });
    expect(docker('inspect', '--format', '{{index .Config.Labels "huahuo.test.owner"}}', container).trim()).toBe(await realpath(process.cwd()));
    expect(docker('inspect', '--format', '{{index .Config.Labels "huahuo.test.purpose"}}', container).trim()).toBe('integration');
    const database = 'huahuo_test_' + ownedRun + '_shared_file_maint';
    docker('exec', container, 'createdb', '--username', 'huahuo_bootstrap', database);
    docker('exec', '--env', 'POSTGRES_DB=' + database, container, 'sh', '/docker-entrypoint-initdb.d/010-roles.sh');
    const url = new URL(migrationUrl!);
    url.pathname = '/' + database;
    const config = { ...migrator, databaseUrl: url.href };
    const candidate = await mkdtemp(join(tmpdir(), 'huahuo-shared-file-maintenance-'));
    const baseline = join(candidate, 'baseline');
    const migrations = join(candidate, 'migrations');
    const id = '20261219-shared-file-documents';
    const changes = 'scripts/release/changes/' + id;
    const preflightSql = changes + '/preflight-db.sql', verifySql = changes + '/verify-db.sql';
    const maintenance = { root: candidate, expectedPending: [65], maintenance: true };
    try {
      await mkdir(baseline);
      await mkdir(migrations);
      await mkdir(join(candidate, changes), { recursive: true });
      for (const file of files.filter(file => file.version <= 65)) {
        await writeFile(join(migrations, file.name), file.sql);
        if (file.version <= 64) await writeFile(join(baseline, file.name), file.sql);
      }
      for (const path of [preflightSql, verifySql]) await writeFile(join(candidate, path), await readFile(path));
      const fixturePlan: ReleasePlan = { ...plan, id,
        database: { migrations: ['0065_shared_file_documents.sql'], preflightSql, verifySql, dataChange: { mode: 'none', reason: 'No history conversion.' } },
        compatibility: { database: false, api: false, tasks: false, configuration: true },
        rollout: { mode: 'maintenance', impact: 'Shared file reads and tasks.', steps: 'Drain old writers.', recovery: 'Inspect the ledger.' },
      };
      await writeFile(join(candidate, 'scripts/release/plan.json'), JSON.stringify(fixturePlan));
      await migrate(config, baseline);
      await expect(migrate(config, undefined, { ...maintenance, expectedPending: [64] })).rejects.toThrow('RELEASE_MAINTENANCE_NOT_VERIFIED');

      const pending = randomUUID();
      const writer = poolFor(config);
      try {
        await writer.query("INSERT INTO tasks(id,user_id,kind,queue,state,trace_id) VALUES($1,$2,'content-asset.extract-original','extraction','queued','file-cutover-test')",
          [pending, randomUUID()]);
      } finally { await writer.end(); }
      await expect(migrate(config, undefined, maintenance)).rejects.toMatchObject({
        code: 'RELEASE_DB_PREFLIGHT_FAILED', failedVersion: 65, applied: [],
      });
      const connected = poolFor(config);
      try {
        await connected.query("UPDATE tasks SET state='cancelled' WHERE id=$1", [pending]);
        await expect(migrate(config, undefined, maintenance)).rejects.toMatchObject({
          code: 'RELEASE_MAINTENANCE_WRITERS_ACTIVE', failedVersion: 65, applied: [],
        });
      } finally { await connected.end(); }
      await expect(preflightMigrations(config, migrations)).resolves.toMatchObject({ current: 64, pending: [65] });
      await expect(migrate(config, undefined, maintenance)).resolves.toEqual({ applied: [65], current: 65 });
      await expect(verifyReleaseDatabase(config, await readReleasePlan(candidate), candidate)).resolves.toMatchObject({ current: 65 });
    } finally { await rm(candidate, { recursive: true, force: true }); }
  }, 25000);

  it.skipIf(!ownedRun)('applies the task closure index only during the approved drained 0070 maintenance', async () => {
    const container = 'huahuo-test-postgres-' + ownedRun;
    const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8', timeout: 10000 });
    expect(docker('inspect', '--format', '{{index .Config.Labels "huahuo.test.owner"}}', container).trim()).toBe(await realpath(process.cwd()));
    expect(docker('inspect', '--format', '{{index .Config.Labels "huahuo.test.purpose"}}', container).trim()).toBe('integration');
    const database = 'huahuo_test_' + ownedRun + '_task_closure_maint';
    docker('exec', container, 'createdb', '--username', 'huahuo_bootstrap', database);
    docker('exec', '--env', 'POSTGRES_DB=' + database, container, 'sh', '/docker-entrypoint-initdb.d/010-roles.sh');
    const url = new URL(migrationUrl!);
    url.pathname = '/' + database;
    const config = { ...migrator, databaseUrl: url.href };
    const candidate = await mkdtemp(join(tmpdir(), 'huahuo-task-closure-maintenance-'));
    const baseline = join(candidate, 'baseline'), migrations = join(candidate, 'migrations');
    const id = '20261220-task-closure';
    const changes = 'scripts/release/changes/' + id;
    const preflightSql = changes + '/preflight-db.sql', verifySql = changes + '/verify-db.sql';
    const maintenance = { root: candidate, expectedPending: [70], maintenance: true };
    try {
      await mkdir(baseline);
      await mkdir(migrations);
      await mkdir(join(candidate, changes), { recursive: true });
      for (const file of files.filter(file => file.version <= 70)) {
        await writeFile(join(migrations, file.name), file.sql);
        if (file.version <= 69) await writeFile(join(baseline, file.name), file.sql);
      }
      for (const path of [preflightSql, verifySql]) await writeFile(join(candidate, path), await readFile(path));
      const fixturePlan: ReleasePlan = { ...plan, id,
        database: { migrations: ['0070_task_outbox_open_order.sql'], preflightSql, verifySql,
          dataChange: { mode: 'none', reason: 'Add an ordered index.' } },
        compatibility: { database: true, api: true, tasks: false, configuration: true },
        rollout: { mode: 'maintenance', impact: 'Document receipt handoff.', steps: 'Drain old Workers.', recovery: 'Inspect the ledger.' } };
      await writeFile(join(candidate, 'scripts/release/plan.json'), JSON.stringify(fixturePlan));
      await migrate(config, baseline);
      await expect(migrate(config, undefined, { root: candidate, expectedPending: [70] })).rejects.toThrow('RELEASE_MIGRATIONS_CHANGED');
      await expect(migrate(config, undefined, { ...maintenance, expectedPending: [69] })).rejects.toThrow('RELEASE_MAINTENANCE_NOT_VERIFIED');
      const task = randomUUID();
      const writer = poolFor(config);
      try {
        await writer.query(`INSERT INTO tasks(id,kind,queue,state,lease_owner,lease_until,trace_id)
          VALUES($1,'maintenance.check','maintenance','running',$2,now()+interval '1 minute','task-closure-fixture')`, [task, randomUUID()]);
        await expect(migrate(config, undefined, maintenance)).rejects.toMatchObject({
          code: 'RELEASE_DB_PREFLIGHT_FAILED', failedVersion: 70, applied: [],
        });
        await writer.query("UPDATE tasks SET state='queued',lease_owner=NULL,lease_until=NULL WHERE id=$1", [task]);
        await expect(migrate(config, undefined, maintenance)).rejects.toMatchObject({
          code: 'RELEASE_MAINTENANCE_WRITERS_ACTIVE', failedVersion: 70, applied: [],
        });
      } finally { await writer.end(); }
      await expect(preflightMigrations(config, migrations)).resolves.toMatchObject({ current: 69, pending: [70] });
      await expect(migrate(config, undefined, maintenance)).resolves.toEqual({ applied: [70], current: 70 });
      await expect(verifyReleaseDatabase(config, await readReleasePlan(candidate), candidate)).resolves.toMatchObject({ current: 70 });
      const reader = poolFor(config);
      try {
        expect((await reader.query('SELECT state FROM tasks WHERE id=$1', [task])).rows).toEqual([{ state: 'queued' }]);
      } finally { await reader.end(); }
    } finally { await rm(candidate, { recursive: true, force: true }); }
  }, 25000);

  it('drops only an empty, unreferenced table and can retry safely', async () => {
    if (!ownedRun) throw new Error('REAL_ISOLATED_TEST_DATABASE_REQUIRED: run scripts/integration.mjs');
    const container = `huahuo-test-postgres-${ownedRun}`;
    const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8', timeout: 10000 });
    const labels = JSON.parse(docker('inspect', '--format', '{{json .Config.Labels}}', container));
    expect(labels).toMatchObject({
      'huahuo.test.run': ownedRun,
      'huahuo.test.purpose': 'integration',
      'huahuo.test.owner': await realpath(process.cwd()),
    });
    const database = `huahuo_test_${ownedRun}_drop_empty`;
    docker('exec', container, 'createdb', '--username', 'huahuo_bootstrap', database);
    docker('exec', '--env', `POSTGRES_DB=${database}`, container, 'sh', '/docker-entrypoint-initdb.d/010-roles.sh');
    const url = new URL(migrationUrl!);
    url.pathname = `/${database}`;
    const config = { ...migrator, databaseUrl: url.href };
    const candidate = await mkdtemp(join(tmpdir(), 'huahuo-guarded-drop-'));
    const fixturePool = poolFor(config);
    const migrations = join(candidate, 'migrations');
    const filename = `${String(next).padStart(4, '0')}_retire_legacy.sql`;
    const verifySql = 'scripts/release/changes/drop-empty-test/verify-db.sql';
    const fixturePlan: ReleasePlan = { ...plan, id: 'drop-empty-test',
      database: { ...plan.database, migrations: [filename], verifySql,
        compatibilityEvidence: { retiredCallers: 'Only this test accesses the fixture.' } },
      rollout: { mode: 'automatic', impact: 'Isolated table fixture', steps: 'Remove the empty table',
        recovery: 'Check schema and migration history' } };
    const guarded = buildDropEmptyTable('legacy_items');
    const options = { root: candidate, expectedPending: [next] };
    const assertUnapplied = () => expect(preflightMigrations(config, migrations))
      .resolves.toMatchObject({ current, pending: [next] });
    try {
      await mkdir(migrations);
      await mkdir(join(candidate, 'scripts/release/changes/drop-empty-test'), { recursive: true });
      for (const file of files) await writeFile(join(migrations, file.name), file.sql);
      await migrate(config, migrations);
      await writeFile(join(migrations, filename), guarded.migrationSql);
      await writeFile(join(candidate, verifySql), guarded.verifySql);
      await writeFile(join(candidate, 'scripts/release/plan.json'), JSON.stringify(fixturePlan));
      await fixturePool.query('CREATE TABLE public.legacy_items (id integer PRIMARY KEY)');
      await expect(checkReleaseHistory(config, fixturePlan, candidate)).resolves.toMatchObject({ pending: [next] });
      await fixturePool.query('INSERT INTO public.legacy_items VALUES (1)');
      await expect(migrate(config, undefined, options)).rejects.toMatchObject({
        code: 'MIGRATION_SQL_FAILED', cause: { message: 'DROP_TABLE_NOT_EMPTY' }, failedVersion: next, applied: [],
      });
      await assertUnapplied();

      await fixturePool.query('ALTER TABLE public.legacy_items ENABLE ROW LEVEL SECURITY; ALTER TABLE public.legacy_items FORCE ROW LEVEL SECURITY');
      expect((await fixturePool.query('SELECT id FROM public.legacy_items')).rows).toEqual([]);
      await expect(migrate(config, undefined, options)).rejects.toMatchObject({
        code: 'MIGRATION_SQL_FAILED', cause: { code: '42501' },
      });
      await assertUnapplied();
      await fixturePool.query('ALTER TABLE public.legacy_items DISABLE ROW LEVEL SECURITY');
      expect((await fixturePool.query('SELECT id FROM public.legacy_items')).rows).toEqual([{ id: 1 }]);

      await fixturePool.query('DELETE FROM public.legacy_items WHERE id = 1');
      const serializableUrl = new URL(url);
      serializableUrl.searchParams.set('options', '-c default_transaction_isolation=serializable');
      await expect(migrate({ ...config, databaseUrl: serializableUrl.href }, undefined, options))
        .rejects.toMatchObject({ code: 'MIGRATION_SQL_FAILED', cause: { message: 'DROP_TABLE_REQUIRES_READ_COMMITTED' } });
      await assertUnapplied();

      await fixturePool.query('CREATE VIEW public.legacy_items_view AS SELECT id FROM public.legacy_items');
      await expect(migrate(config, undefined, options)).rejects.toMatchObject({
        code: 'MIGRATION_SQL_FAILED', cause: { code: '2BP01' },
      });
      await assertUnapplied();
      expect((await fixturePool.query('SELECT id FROM public.legacy_items_view')).rows).toEqual([]);
      await fixturePool.query('DROP VIEW public.legacy_items_view');

      await expect(migrate(config, undefined, options)).resolves.toEqual({ applied: [next], current: next });
      await expect(verifyReleaseDatabase(config, fixturePlan, candidate)).resolves.toEqual({ assertionCount: 2, current: next });
      const history = await preflightMigrations(config, migrations);
      expect(history).toMatchObject({ applied: [...files.map(file => file.version), next], pending: [] });
      await expect(migrate(config, undefined, { root: candidate, expectedPending: history.pending }))
        .resolves.toEqual({ applied: [], current: next });
    } finally {
      try { await fixturePool.end(); }
      finally { await rm(candidate, { recursive: true, force: true }); }
    }
  }, 25000);
  it.skipIf(!ownedRun)('distinguishes RDS platform membership, explicit admission grants and actual runtime permissions', async () => {
    // Only the integration runner's own disposable PostgreSQL provides the
    // bootstrap session needed to simulate provider role memberships.
    const database = new URL(migrationUrl!).pathname.slice(1);
    const container = `huahuo-test-postgres-${ownedRun}`;
    const label = (name: string) => execFileSync('docker', ['inspect', '--format',
      `{{index .Config.Labels "huahuo.test.${name}"}}`, container], { encoding: 'utf8' }).trim();
    expect(label('run')).toBe(ownedRun);
    expect(label('purpose')).toBe('integration');
    expect(label('owner')).toBe(await realpath(process.cwd()));
    const source = await readFile('scripts/release/changes/20261221-document-independent-scale-in/verify-db.sql', 'utf8');
    const sql = source.trim().replace(/;$/, '');
    const appConfigs = (await readFile('scripts/release/changes/20261207-app-configs/verify-db.sql', 'utf8')).trim().replace(/;$/, '');
    const recorderCodes = (await readFile('scripts/release/changes/20261210-independent-membership-redemption/verify-db.sql', 'utf8')).trim().replace(/;$/, '');
    const checkAs = (role: string, stage: string, assertions = sql) => `SET LOCAL ROLE ${role};
      SELECT '${stage}', bool_and(ok) FROM (${assertions}) AS checks; RESET ROLE;`;
    const table = 'public.funasr_ack_node_pools';
    const input = `BEGIN;
      CREATE ROLE fixture_rds_platform NOLOGIN;
      GRANT ALL ON ${table} TO fixture_rds_platform;
      GRANT fixture_rds_platform TO huahuo_admin;
      CREATE ROLE huahuo_normal LOGIN;
      GRANT SELECT, INSERT, UPDATE ON ${table} TO huahuo_normal;
      GRANT ALL ON public.app_configs TO fixture_rds_platform;
      GRANT SELECT, INSERT, UPDATE ON public.app_configs TO huahuo_normal;
      ${checkAs('huahuo_normal', 'app configs ordinary runtime', appConfigs)}
      ${checkAs('huahuo_admin', 'app configs platform account used as runtime', appConfigs)}
      REVOKE UPDATE ON public.app_configs FROM huahuo_admin;
      ${checkAs('huahuo_normal', 'app configs missing explicit grant', appConfigs)}
      SET LOCAL ROLE huahuo_migrator;
      GRANT UPDATE ON public.app_configs TO huahuo_admin;
      RESET ROLE;
      GRANT DELETE ON public.app_configs TO huahuo_normal;
      ${checkAs('huahuo_normal', 'app configs excess runtime grant', appConfigs)}
      REVOKE DELETE ON public.app_configs FROM huahuo_normal;
      ${checkAs('huahuo_normal', 'app configs restored grants', appConfigs)}
      ${checkAs('huahuo_normal', 'ordinary runtime')}
      ${checkAs('huahuo_migrator', 'migration owner')}
      ${checkAs('huahuo_admin', 'platform account used as runtime')}
      REVOKE SELECT(document_observed_at) ON ${table} FROM huahuo_admin;
      ${checkAs('huahuo_normal', 'inherited read cannot replace explicit grant')}
      GRANT SELECT(document_observed_at), UPDATE(desired_operation) ON ${table} TO huahuo_admin;
      ${checkAs('huahuo_migrator', 'extra control column')}
      REVOKE UPDATE(desired_operation) ON ${table} FROM huahuo_admin;
      REVOKE SELECT(document_ready_bindings) ON ${table} FROM huahuo_admin;
      ${checkAs('huahuo_normal', 'missing physical binding grant')}
      GRANT SELECT(document_ready_bindings), UPDATE(document_removal_instances) ON ${table} TO huahuo_admin;
      ${checkAs('huahuo_migrator', 'extra targeted removal grant')}
      REVOKE UPDATE(document_removal_instances) ON ${table} FROM huahuo_admin;
      GRANT UPDATE(max_concurrency) ON ${table} TO PUBLIC;
      ${checkAs('huahuo_normal', 'public control column')}
      REVOKE UPDATE(max_concurrency) ON ${table} FROM PUBLIC;
      ${checkAs('huahuo_normal', 'restored explicit grants')}
      ALTER ROLE huahuo_normal CREATEROLE;
      ${checkAs('huahuo_normal', 'privileged runtime')}
      ALTER ROLE huahuo_normal NOCREATEROLE;
      GRANT fixture_rds_platform TO huahuo_normal;
      ${checkAs('huahuo_normal', 'runtime inherits platform permissions')}
      REVOKE fixture_rds_platform FROM huahuo_normal;
      REVOKE UPDATE ON ${table} FROM huahuo_normal;
      ${checkAs('huahuo_normal', 'missing runtime capacity write')}
      GRANT SELECT ON public.redemption_codes TO fixture_rds_platform;
      GRANT SELECT, INSERT ON public.membership_grants TO huahuo_normal;
      GRANT SELECT ON public.redemption_codes TO huahuo_normal;
      GRANT UPDATE(grant_id, updated_at) ON public.redemption_codes TO huahuo_normal;
      GRANT INSERT(redemption_code, grant_days) ON public.redemption_codes TO huahuo_normal;
      ${checkAs('huahuo_normal', 'redemption uses ordinary runtime', recorderCodes)}
      ${checkAs('huahuo_admin', 'redemption platform account used as runtime', recorderCodes)}
      REVOKE UPDATE(grant_id) ON public.redemption_codes FROM huahuo_normal;
      ${checkAs('huahuo_normal', 'redemption missing runtime write', recorderCodes)}
      GRANT UPDATE(grant_id) ON public.redemption_codes TO huahuo_normal;
      GRANT SELECT(redemption_code) ON public.redemption_codes TO PUBLIC;
      ${checkAs('huahuo_normal', 'redemption public column grant', recorderCodes)}
      ROLLBACK;`;
    const result = execFileSync('docker', ['exec', '-i', container, 'psql', '-XqAt',
      '-v', 'ON_ERROR_STOP=1', '-U', 'huahuo_bootstrap', '-d', database], { input, encoding: 'utf8', timeout: 15000 });
    expect(result.trim().split('\n')).toEqual([
      'app configs ordinary runtime|t', 'app configs platform account used as runtime|f',
      'app configs missing explicit grant|f', 'app configs excess runtime grant|f', 'app configs restored grants|t',
      'ordinary runtime|t', 'migration owner|t', 'platform account used as runtime|f',
      'inherited read cannot replace explicit grant|f', 'extra control column|f',
      'missing physical binding grant|f', 'extra targeted removal grant|f', 'public control column|f',
      'restored explicit grants|t', 'privileged runtime|f', 'runtime inherits platform permissions|f',
      'missing runtime capacity write|f',
      'redemption uses ordinary runtime|t', 'redemption platform account used as runtime|f',
      'redemption missing runtime write|f', 'redemption public column grant|f',
    ]);
  });
  it('does not initialize or recreate migration history when the target has no history table', async () => {
    // This fixture hides only the isolated test DB history, then restores the
    // same table and grants. It never deletes history or any business rows.
    await pool.query(`ALTER TABLE public.schema_migrations RENAME TO ${historyBackup}`);
    try {
      await expect(checkReleaseHistory(migrator, await loadFixture(), directory)).rejects.toThrow('RELEASE_DATABASE_NOT_INITIALIZED');
      expect((await pool.query("SELECT to_regclass('public.schema_migrations')::text AS name")).rows[0]?.name).toBeNull();
    } finally { await pool.query(`ALTER TABLE public.${historyBackup} RENAME TO schema_migrations`); }
    expect((await pool.query('SELECT version FROM public.schema_migrations ORDER BY version')).rows).toEqual(expectedHistory);
  });
  it('blocks undeclared pending migrations and post-migration verification until they are applied', async () => {
    const filename = `${String(next).padStart(4, '0')}_pending.sql`;
    const path = join(directory, 'migrations', filename);
    await writeFile(path, `CREATE TABLE release_gate_never_created_${suffix}(id integer);`);
    try {
      await expect(checkReleaseHistory(migrator, await loadFixture(), directory)).rejects.toThrow('RELEASE_UNDECLARED_MIGRATION');
      plan.database.migrations = [filename];
      await expect(checkReleaseHistory(migrator, await loadFixture(), directory)).resolves.toMatchObject({ applied: files.map(file => file.version), pending: [next], current, target: next });
      await expect(verifyReleaseDatabase(migrator, await loadFixture(), directory)).rejects.toThrow('RELEASE_MIGRATIONS_PENDING');
      expect((await pool.query("SELECT to_regclass($1)::text AS name", [`public.release_gate_never_created_${suffix}`])).rows[0]?.name).toBeNull();
      expect((await pool.query('SELECT version FROM public.schema_migrations ORDER BY version')).rows).toEqual(expectedHistory);
    } finally { plan.database.migrations = []; await rm(path); }
  });
  it('validates all persisted settings before applying declared SQL', async () => {
    const filename = `${String(next).padStart(4, '0')}_settings_probe.sql`;
    const path = join(directory, 'migrations', filename);
    const snapshot = (await pool.query('SELECT "values" FROM public.runtime_configuration WHERE singleton=true')).rows[0].values;
    await writeFile(path, 'SELECT 1;');
    plan.database.migrations = [filename];
    try {
      await pool.query(`UPDATE public.runtime_configuration SET "values"="values" || $1::jsonb WHERE singleton=true`,
        [JSON.stringify({ 'rag.contentAssetRerankBudgetMs': 200, 'features.contentAssetIndexing': true, 'deployment.drainTimeoutMs': 720_000 })]);
      await expect(checkReleaseHistory(migrator, await loadFixture(), directory)).resolves.toMatchObject({ pending: [next], drainTimeoutMs: 720_000 });
      await pool.query(`UPDATE public.runtime_configuration SET "values"="values" || '{"tasks.maxAttempts":0}'::jsonb WHERE singleton=true`);
      await expect(checkReleaseHistory(migrator, await loadFixture(), directory)).rejects.toMatchObject({ code: 'CONFIGURATION_INVALID' });
    } finally {
      plan.database.migrations = [];
      await pool.query('UPDATE public.runtime_configuration SET "values"=$1 WHERE singleton=true', [JSON.stringify(snapshot)]);
      await rm(path);
    }
  });
  it('runs the fixed zero-foreign-key assertion and the declared SQL with the actual application account', async () => {
    plan.database.verifySql = 'scripts/release/changes/gate-test/verify-db.sql';
    await writeFile(join(directory, plan.database.verifySql), `SELECT 'fixture_read' AS check_name,count(*)=1 AS ok FROM public.${table}`);
    try { await expect(verifyReleaseDatabase(applicationRole, await loadFixture(), directory)).resolves.toEqual({ assertionCount: 2, current }); }
    finally { plan.database.verifySql = null; }
  });
});
