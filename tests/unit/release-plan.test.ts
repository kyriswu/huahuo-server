import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readReleasePlan, ReleasePlanError, reviewReleasePlan, validateReleasePlan, type ReleasePlan } from '../../src/release/plan.js';

let root: string, base: string, plan: ReleasePlan;
function git(...args: string[]): string {
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
async function put(path: string, content: string): Promise<void> {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), content);
}
function commit(): string { git('add', '--all'); git('commit', '--quiet', '-m', 'fixture'); return git('rev-parse', 'HEAD'); }
async function save(): Promise<void> { await put('scripts/release/plan.json', JSON.stringify(plan)); }
async function verifyFile(): Promise<void> {
  plan.database.verifySql = `scripts/release/changes/${plan.id}/verify-db.sql`;
  await put(plan.database.verifySql, 'SELECT true AS passed;\n');
}

describe('reviewed release plan', () => {
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'huahuo-release-plan-'));
    git('init', '--quiet'); git('config', 'user.email', 'release-fixture@example.invalid'); git('config', 'user.name', 'Release fixture');
    await put('migrations/0001_initial_schema.sql', 'CREATE TABLE fixture(id integer);\n');
    await put('.env.example', 'APP_ENV=test\n');
    await put('compose.yaml', 'services: {}\n');
    base = commit();
    plan = { version: 1, id: 'test-release', baseRevision: base, services: ['api-server', 'worker', 'scheduler', 'admin'],
      database: { migrations: [], verifySql: null, dataChange: { mode: 'none', reason: '' } },
      configuration: { mode: 'reuse', changes: [], reviewedFiles: [] }, dependencies: [],
      backfill: { required: false, reference: null }, compatibility: { database: true, api: true, tasks: true, configuration: true }, smoke: 'authenticated' };
  });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  it.each(['admin', 'h5', 'web'] as const)('requires %s for an unshipped page change from an earlier commit', async role => {
    await put(role + '-ui/src/main.ts', 'export const title = "new";');
    commit();
    plan.services = ['worker'];
    await save();
    commit();
    await expect(reviewReleasePlan(plan, root)).rejects.toThrow('RELEASE_PLAN_' + role.toUpperCase() + '_REQUIRED');
    plan.services.push(role);
    await expect(reviewReleasePlan(plan, root)).resolves.toMatchObject({ serviceCount: 2 });
  });

  it.each(['worker', 'scheduler', 'api-server'] as const)('checks the cumulative %s entrypoint change', async role => {
    await put('src/entrypoints/' + role + '.ts', 'export const version = 2;');
    commit();
    plan.services = ['admin'];
    await expect(reviewReleasePlan(plan, root)).rejects.toThrow('RELEASE_PLAN_');
    plan.services.push(role);
    await expect(reviewReleasePlan(plan, root)).resolves.toMatchObject({ serviceCount: 2 });
  });

  it('accepts a code-only release and reports only bounded metadata', async () => {
    await put('src/app.ts', 'export const version = 2;\n'); const revision = commit(); await save();
    expect(await validateReleasePlan(await readReleasePlan(root), root)).toEqual({ id: plan.id, baseRevision: base, revision,
      migrationCount: 0, changedFileCount: 1, serviceCount: 4, smoke: 'authenticated', automaticReleaseReady: true });
  });
  it('includes H5 when only the shared graph changes', async () => {
    await put('shared-ui/asset-graph/api.js', 'export const api = {};');
    commit();
    await expect(reviewReleasePlan(plan, root)).rejects.toThrow('RELEASE_PLAN_H5_REQUIRED');
    plan.services = ['h5'];
    await expect(reviewReleasePlan(plan, root)).resolves.toMatchObject({ serviceCount: 1 });
  });

  it('accepts an H5-only release without backend configuration', async () => {
    plan.services = ['h5']; await save();
    expect(await readReleasePlan(root)).toMatchObject({ services: ['h5'] });
  });
  it('permits a test health plan without interpreting it as production approval', async () => {
    plan.smoke = 'health'; expect((await validateReleasePlan(plan, root)).smoke).toBe('health');
  });
  it('accepts an explicit Admin-only release without restarting unrelated roles', async () => {
    plan.services = ['admin'];
    expect(await validateReleasePlan(plan, root)).toMatchObject({ serviceCount: 1, migrationCount: 0 });
  });
  it('requires declared configuration changes to include their affected runtime roles', async () => {
    plan.services = ['admin'];
    plan.configuration.changes = [{ key: 'WORKER_OPTION', operation: 'add', roles: ['worker'], required: false, hasDefault: true }];
    await expect(validateReleasePlan(plan, root)).rejects.toThrow('RELEASE_PLAN_INVALID');
  });
  it('does not restart an unrelated role solely to remove an unused optional ENV key', async () => {
    plan.services = ['admin'];
    plan.configuration.changes = [{ key: 'RETIRED_OPTION', operation: 'remove', roles: ['worker'], required: false, hasDefault: false }];
    expect(await validateReleasePlan(plan, root)).toMatchObject({ serviceCount: 1 });
  });
  it('keeps schema upgrades on the full-role handover path', async () => {
    plan.services = ['admin']; plan.database.migrations = ['0002_schema.sql'];
    await expect(validateReleasePlan(plan, root)).rejects.toThrow('RELEASE_PLAN_INVALID');
  });
  it('allows CI to review maintenance while the ordinary deploy check stops it', async () => {
    plan.rollout = { mode: 'maintenance', impact: 'Legacy callers', steps: 'Pause writes', recovery: 'Reconcile the ledger' };
    await expect(reviewReleasePlan(plan, root)).resolves.toMatchObject({ automaticReleaseReady: false });
    await expect(validateReleasePlan(plan, root)).rejects.toThrow('RELEASE_PLAN_INCOMPATIBLE');
    plan.rollout.mode = 'staged';
    plan.rollout.pendingPrerequisites = ['Confirm old callers have retired'];
    await expect(reviewReleasePlan(plan, root)).resolves.toMatchObject({ automaticReleaseReady: false });
    plan.rollout.pendingPrerequisites = [];
    await expect(validateReleasePlan(plan, root)).resolves.toMatchObject({ automaticReleaseReady: true });
  });
  it('requires the optional preflight and compatibility evidence files to exist in the approved paths', async () => {
    const migration = '0002_schema.sql';
    plan.database.migrations = [migration];
    const preflight = `scripts/release/changes/${plan.id}/preflight-db.sql`;
    plan.database.preflightSql = preflight;
    plan.database.preflightThrough = migration;
    plan.database.compatibilityEvidence = { test: 'tests/integration/legacy-schema.test.ts', caseName: 'old schema reads' };
    await put(`migrations/${migration}`, 'SELECT 1;');
    await verifyFile();
    commit();
    await expect(reviewReleasePlan(plan, root)).rejects.toThrow('RELEASE_PLAN_FILE_INVALID');
    await put(preflight, "SELECT 'old_rows' AS check_name, true AS ok;");
    await expect(reviewReleasePlan(plan, root)).rejects.toThrow('RELEASE_PLAN_FILE_INVALID');
    await put(plan.database.compatibilityEvidence.test, 'export {};');
    commit();
    await expect(reviewReleasePlan(plan, root)).resolves.toMatchObject({ migrationCount: 1 });
    delete plan.database.compatibilityEvidence.caseName;
    await expect(reviewReleasePlan(plan, root)).rejects.toThrow('RELEASE_PLAN_COMPATIBILITY_CASE_REQUIRED');
    plan.database.compatibilityEvidence.caseName = 'old schema reads';
    plan.database.preflightThrough = '0003_unknown.sql';
    await expect(reviewReleasePlan(plan, root)).rejects.toThrow('RELEASE_PLAN_INVALID');
  });
  it('requires every cumulative migration since the deployed base, not just the latest commit', async () => {
    await put('migrations/0002_first.sql', 'SELECT 1;'); commit();
    await put('migrations/0003_second.sql', 'SELECT 2;'); await verifyFile(); commit();
    plan.database.migrations = ['0003_second.sql'];
    await expect(validateReleasePlan(plan, root)).rejects.toThrow('RELEASE_PLAN_MIGRATIONS_MISMATCH');
    plan.database.migrations = ['0003_second.sql', '0002_first.sql'];
    expect((await validateReleasePlan(plan, root)).migrationCount).toBe(2);
  });
  it.each(['edit', 'delete', 'rename'])('freezes historical SQL against %s', async change => {
    if (change === 'edit') await put('migrations/0001_initial_schema.sql', 'SELECT 1;');
    if (change === 'delete') await rm(join(root, 'migrations/0001_initial_schema.sql'));
    if (change === 'rename') git('mv', 'migrations/0001_initial_schema.sql', 'migrations/0001_renamed.sql');
    commit(); await expect(validateReleasePlan(plan, root)).rejects.toThrow('RELEASE_PLAN_MIGRATION_HISTORY_CHANGED');
  });
  it('rejects duplicate migration numbers in candidate files', async () => {
    await put('migrations/0002_a.sql', 'SELECT 1;'); await put('migrations/0002_b.sql', 'SELECT 2;'); commit();
    await expect(validateReleasePlan(plan, root)).rejects.toThrow('RELEASE_PLAN_INVALID');
  });
  it('rejects newly inserted older migration numbers', async () => {
    await put('migrations/0003_old.sql', 'SELECT 3;'); plan.baseRevision = commit();
    await put('migrations/0002_late.sql', 'SELECT 2;'); commit(); plan.database.migrations = ['0002_late.sql'];
    await expect(validateReleasePlan(plan, root)).rejects.toThrow('RELEASE_PLAN_MIGRATIONS_MISMATCH');
  });
  it('rejects a manifest migration that is absent from the candidate', async () => {
    plan.database.migrations = ['0002_absent.sql'];
    await expect(validateReleasePlan(plan, root)).rejects.toThrow('RELEASE_PLAN_MIGRATIONS_MISMATCH');
  });
  it('requires verification SQL for a new migration', async () => {
    await put('migrations/0002_new.sql', 'SELECT 1;'); commit(); plan.database.migrations = ['0002_new.sql'];
    await expect(validateReleasePlan(plan, root)).rejects.toThrow('RELEASE_PLAN_DB_VERIFICATION_REQUIRED');
  });
  it.each(['src/db/schema.ts', 'src/modules/users/repository.ts', 'src/repositories/users.ts'])('requires SQL verification when %s changes without SQL', async path => {
    await put(path, 'export const query = true;'); commit();
    await expect(validateReleasePlan(plan, root)).rejects.toThrow('RELEASE_PLAN_DB_VERIFICATION_REQUIRED');
    await verifyFile(); expect((await validateReleasePlan(plan, root)).migrationCount).toBe(0);
  });
  it.each(['.env.example', 'compose.yaml', 'src/config/config.ts'])('requires explicit review of changed config path %s', async path => {
    await put(path, '# candidate configuration\n'); commit();
    await expect(validateReleasePlan(plan, root)).rejects.toThrow('RELEASE_PLAN_CONFIG_REVIEW_REQUIRED');
    plan.configuration.reviewedFiles = [path]; await expect(validateReleasePlan(plan, root)).resolves.toMatchObject({ id: plan.id });
  });
  it('allows declared config changes only with a separately prepared candidate', async () => {
    plan.configuration.changes.push({ key: 'NEW_FEATURE', operation: 'add', roles: ['api-server', 'migrate'], required: true, hasDefault: false });
    await expect(validateReleasePlan(plan, root)).rejects.toThrow('RELEASE_PLAN_INVALID');
    plan.configuration.mode = 'candidate'; await expect(validateReleasePlan(plan, root)).resolves.toMatchObject({ id: plan.id });
  });
  it('reuses actual environment values for an added optional variable with a reviewed default', async () => {
    plan.configuration.changes.push({ key: 'OPTIONAL_BUDGET', operation: 'add', roles: ['migrate'], required: false, hasDefault: true });
    await expect(validateReleasePlan(plan, root)).resolves.toMatchObject({ id: plan.id });
    plan.configuration.changes[0]!.operation = 'change';
    await expect(validateReleasePlan(plan, root)).rejects.toThrow('RELEASE_PLAN_INVALID');
  });
  it('requires a reviewed configuration assertion for changed values and checks its file', async () => {
    plan.configuration.mode = 'candidate';
    plan.configuration.changes = [{ key: 'BUDGET', operation: 'change', roles: ['worker'], required: true, hasDefault: false }];
    await save(); await expect(readReleasePlan(root)).rejects.toThrow('RELEASE_PLAN_INVALID');
    plan.configuration.verifyFile = `scripts/release/changes/${plan.id}/verify-config.mjs`;
    await save(); await expect(validateReleasePlan(await readReleasePlan(root), root)).rejects.toThrow('RELEASE_PLAN_FILE_INVALID');
    await put(plan.configuration.verifyFile, "if (process.env.SERVICE_ROLE === 'worker' && process.env.BUDGET !== '20') process.exitCode = 1;");
    await expect(validateReleasePlan(await readReleasePlan(root), root)).resolves.toMatchObject({ id: plan.id });
    plan.configuration.verifyFile = '../private.mjs';
    await save(); await expect(readReleasePlan(root)).rejects.toThrow('RELEASE_PLAN_INVALID');
  });
  it('reuses the successful ENV snapshot after reviewed code stops reading optional retired keys', async () => {
    await put('src/config/config.ts', 'export const timeout = process.env.SHUTDOWN_TIMEOUT_MS;\n');
    await put('compose.yaml', 'services:\n  worker:\n    stop_grace_period: ${STOP_GRACE_PERIOD}\n');
    const snapshot = 'SHUTDOWN_TIMEOUT_MS=300000\nSTOP_GRACE_PERIOD=330s\n';
    await put('successful.env', snapshot);
    plan.baseRevision = commit();
    await put('src/config/config.ts', "export const timeoutSource = 'database-setting';\n");
    await put('compose.yaml', 'services:\n  worker: {}\n');
    commit();
    plan.configuration.changes = ['SHUTDOWN_TIMEOUT_MS', 'STOP_GRACE_PERIOD'].map(key => ({
      key, operation: 'remove', roles: ['worker'], required: false, hasDefault: false,
    }));
    await save();
    await expect(validateReleasePlan(await readReleasePlan(root), root)).rejects.toThrow('RELEASE_PLAN_CONFIG_REVIEW_REQUIRED');
    plan.configuration.reviewedFiles = ['src/config/config.ts', 'compose.yaml'];
    await save();
    await expect(validateReleasePlan(await readReleasePlan(root), root)).resolves.toMatchObject({ id: plan.id });
    expect(await readFile(join(root, 'successful.env'), 'utf8')).toBe(snapshot);
  });
  it.each([false, true])('still requires candidate ENV for a required removal, hasDefault=%s', async hasDefault => {
    plan.configuration.changes = [{ key: 'REQUIRED_VALUE', operation: 'remove', roles: ['worker'], required: true, hasDefault }];
    await save();
    await expect(readReleasePlan(root)).rejects.toThrow('RELEASE_PLAN_INVALID');
    plan.configuration.mode = 'candidate';
    await save();
    await expect(validateReleasePlan(await readReleasePlan(root), root)).resolves.toMatchObject({ id: plan.id });
  });
  it('accepts reviewed small inline data changes without a blanket SQL/DML ban', async () => {
    await put('migrations/0002_config_fix.sql', 'UPDATE fixture SET id=2 WHERE id=1;'); await verifyFile(); commit();
    plan.database.migrations = ['0002_config_fix.sql']; plan.database.dataChange = { mode: 'inline', reason: 'Reviewed bounded startup configuration correction.' };
    expect((await validateReleasePlan(plan, root)).migrationCount).toBe(1);
  });
  it('records separate backfill instructions without executing them', async () => {
    plan.database.dataChange = { mode: 'separate', reason: 'Large historical data correction reviewed separately.' };
    plan.backfill = { required: true, reference: 'docs/backfill.md' }; await put('docs/backfill.md', 'Plan only; no execution.');
    await expect(validateReleasePlan(plan, root)).resolves.toMatchObject({ id: plan.id });
  });
  it.each(['database', 'api', 'tasks', 'configuration'] as const)('blocks automatic release with incompatible %s', async key => {
    plan.compatibility[key] = false; await expect(validateReleasePlan(plan, root)).rejects.toThrow('RELEASE_PLAN_INCOMPATIBLE');
    await expect(reviewReleasePlan(plan, root)).resolves.toMatchObject({ automaticReleaseReady: false });
  });
  it('still checks historical SQL and cumulative config changes in review mode', async () => {
    plan.compatibility.api = false;
    await put('migrations/0001_initial_schema.sql', 'SELECT 1;'); commit();
    await expect(reviewReleasePlan(plan, root)).rejects.toThrow('RELEASE_PLAN_MIGRATION_HISTORY_CHANGED');
    await put('migrations/0001_initial_schema.sql', 'CREATE TABLE fixture(id integer);\n');
    await put('src/config/config.ts', 'export const changed = true;'); commit();
    await expect(reviewReleasePlan(plan, root)).rejects.toThrow('RELEASE_PLAN_CONFIG_REVIEW_REQUIRED');
  });
  it('reads the fresh-only baseline consolidation plan and refuses automatic deployment', async () => {
    plan.baseRevision = '65e03b27afcbd97876db4c08ef01df754b9426dc';
    plan.database.bootstrap = 'fresh-only';
    plan.database.migrations = ['0001_initial_schema.sql'];
    plan.database.dataChange = { mode: 'inline', reason: 'Initialize a replacement local database.' };
    plan.compatibility.database = false;
    await verifyFile(); await save();
    await expect(readReleasePlan(root)).resolves.toEqual(plan);
    await expect(validateReleasePlan(plan, root)).rejects.toThrow('RELEASE_PLAN_INCOMPATIBLE');
    await expect(reviewReleasePlan(plan, root)).rejects.toThrow('RELEASE_PLAN_BASE_INVALID');

    plan.compatibility.database = true;
    await save();
    await expect(readReleasePlan(root)).rejects.toThrow('RELEASE_PLAN_INVALID');
    plan.compatibility.database = false;

    plan.database.migrations.push('0002_extra.sql');
    await save();
    await expect(readReleasePlan(root)).rejects.toThrow('RELEASE_PLAN_INVALID');
    plan.database.migrations.pop();

    plan.baseRevision = base;
    await save();
    await expect(readReleasePlan(root)).rejects.toThrow('RELEASE_PLAN_INVALID');
  });
  it('reviews one baseline replacement and freezes that file on the same fresh-only plan', async () => {
    const objectDirectory = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-path', 'objects'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    await put('.git/objects/info/alternates', objectDirectory);
    plan.baseRevision = '65e03b27afcbd97876db4c08ef01df754b9426dc';
    git('checkout', '--quiet', '--detach', plan.baseRevision);
    await rm(join(root, 'migrations'), { recursive: true });
    await put('migrations/0001_initial_schema.sql', 'SELECT 1;');
    plan.database.bootstrap = 'fresh-only';
    plan.database.migrations = ['0001_initial_schema.sql'];
    plan.database.dataChange = { mode: 'inline', reason: 'Initialize a replacement local database.' };
    plan.compatibility.database = false;
    await verifyFile(); const resetRevision = commit();

    await expect(reviewReleasePlan(plan, root)).resolves.toMatchObject({ migrationCount: 1, automaticReleaseReady: false });
    await put('migrations/0001_initial_schema.sql', 'SELECT 3;');
    git('add', 'migrations/0001_initial_schema.sql');
    const rewrittenMerge = git('commit-tree', git('write-tree'), '-p', resetRevision, '-p', plan.baseRevision, '-m', 'modify in merge');
    git('reset', '--hard', rewrittenMerge);
    await expect(reviewReleasePlan(plan, root)).rejects.toThrow('RELEASE_PLAN_MIGRATION_HISTORY_CHANGED');

    git('reset', '--hard', resetRevision);
    await put('migrations/0001_initial_schema.sql', 'SELECT 2;'); commit();
    await expect(reviewReleasePlan(plan, root)).rejects.toThrow('RELEASE_PLAN_MIGRATION_HISTORY_CHANGED');
  });
  it('rejects unknown and divergent deployed baselines', async () => {
    plan.baseRevision = 'f'.repeat(40); await expect(validateReleasePlan(plan, root)).rejects.toThrow('RELEASE_PLAN_BASE_INVALID');
    await put('first.txt', 'one'); const branch = commit(); git('checkout', '--quiet', '--detach', base);
    await put('other.txt', 'two'); commit(); plan.baseRevision = branch;
    await expect(validateReleasePlan(plan, root)).rejects.toThrow('RELEASE_PLAN_BASE_INVALID');
  });
  it('uses the full candidate merge diff', async () => {
    git('checkout', '--quiet', '-b', 'candidate'); await put('src/db/repository.ts', 'export const changed = true;'); commit();
    git('checkout', '--quiet', '-b', 'target', base); await put('other.txt', 'unrelated target change'); commit();
    git('merge', '--no-ff', '--quiet', '-m', 'candidate merge', 'candidate');
    await expect(validateReleasePlan(plan, root)).rejects.toThrow('RELEASE_PLAN_DB_VERIFICATION_REQUIRED');
  });
  it('does not treat uncommitted business edits as a verified candidate', async () => {
    await put('migrations/0002_uncommitted.sql', 'SELECT 1;'); plan.database.migrations = ['0002_uncommitted.sql'];
    await expect(validateReleasePlan(plan, root)).rejects.toThrow('RELEASE_PLAN_MIGRATIONS_MISMATCH');
  });
  it('requires readable referenced verification and dependency files', async () => {
    plan.database.verifySql = `scripts/release/changes/${plan.id}/verify-db.sql`;
    await expect(validateReleasePlan(plan, root)).rejects.toThrow('RELEASE_PLAN_FILE_INVALID'); await verifyFile();
    plan.dependencies = [{ name: 'parser', checkFile: `scripts/release/changes/${plan.id}/verify-external.mjs` }];
    await expect(validateReleasePlan(plan, root)).rejects.toThrow('RELEASE_PLAN_FILE_INVALID');
    await put(plan.dependencies[0]!.checkFile, 'throw new Error("must never execute");');
    await expect(validateReleasePlan(plan, root)).resolves.toMatchObject({ id: plan.id });
  });
  it('rejects symlink plan files', async () => {
    await save(); git('add', '--all'); await rm(join(root, 'scripts/release/plan.json'));
    await put('other.json', JSON.stringify(plan)); await symlink('../../other.json', join(root, 'scripts/release/plan.json'));
    await expect(readReleasePlan(root)).rejects.toThrow('RELEASE_PLAN_FILE_INVALID');
  });
  it.each([
    ['unknown field', (p: ReleasePlan) => Object.assign(p, { token: 'secret-value' })],
    ['invalid id', (p: ReleasePlan) => { p.id = '../bad'; }],
    ['mutable base', (p: ReleasePlan) => { p.baseRevision = 'main'; }],
    ['empty services', (p: ReleasePlan) => { p.services = []; }],
    ['duplicate services', (p: ReleasePlan) => { p.services = ['worker', 'worker']; }],
    ['unknown service', (p: ReleasePlan) => Object.assign(p, { services: ['foreign-service'] })],
    ['migration traversal', (p: ReleasePlan) => { p.database.migrations = ['../0002_bad.sql']; }],
    ['duplicate migration', (p: ReleasePlan) => { p.database.migrations = ['0002_a.sql', '0002_a.sql']; }],
    ['wrong verification path', (p: ReleasePlan) => { p.database.verifySql = 'docs/verify.sql'; }],
    ['config secret', (p: ReleasePlan) => Object.assign(p.configuration, { value: 'secret-value' })],
    ['review traversal', (p: ReleasePlan) => { p.configuration.reviewedFiles = ['../.env']; }],
    ['missing data reason', (p: ReleasePlan) => { p.database.dataChange = { mode: 'inline', reason: '  ' }; }],
    ['separate without reference', (p: ReleasePlan) => { p.database.dataChange = { mode: 'separate', reason: 'large' }; }],
    ['backfill for inline', (p: ReleasePlan) => { p.database.dataChange = { mode: 'inline', reason: 'small' }; p.backfill = { required: true, reference: 'docs/task.md' }; }],
    ['script as backfill', (p: ReleasePlan) => { p.database.dataChange = { mode: 'separate', reason: 'large' }; p.backfill = { required: true, reference: 'scripts/task.sh' }; }],
    ['external arbitrary script', (p: ReleasePlan) => { p.dependencies = [{ name: 'parser', checkFile: 'scripts/arbitrary.mjs' }]; }],
    ['unknown smoke', (p: ReleasePlan) => Object.assign(p, { smoke: 'skip' })],
  ])('rejects schema error: %s', async (_name, mutate) => {
    mutate(plan); await save(); await expect(readReleasePlan(root)).rejects.toBeInstanceOf(ReleasePlanError);
  });
  it('rejects malformed or oversized JSON without exposing its content', async () => {
    await put('scripts/release/plan.json', '{secret-value'); await expect(readReleasePlan(root)).rejects.toThrow('RELEASE_PLAN_INVALID');
    await put('scripts/release/plan.json', 's'.repeat(65537)); await expect(readReleasePlan(root)).rejects.toThrow('RELEASE_PLAN_FILE_INVALID');
  });
  it('CLI emits a fixed failure and exits nonzero', async () => {
    await put('scripts/release/plan.json', '{secret-value');
    let result: { stdout?: string | Buffer; stderr?: string | Buffer; status?: number } = {};
    try { execFileSync(process.execPath, ['--disable-warning=DEP0205', '--import', 'tsx', resolve('src/entrypoints/release-plan.ts'), '--root', root], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch (error) { result = error as typeof result; }
    expect(result.status).toBe(1); expect(result.stdout).toBe('');
    expect(JSON.parse(String(result.stderr))).toEqual({ status: 'failed', code: 'RELEASE_PLAN_INVALID' });
  });
  it('CLI review permits a clean incompatible candidate but never an uncommitted one or deployment', async () => {
    plan.compatibility.api = false; await save();
    const common = ['--disable-warning=DEP0205', '--import', 'tsx', resolve('src/entrypoints/release-plan.ts')];
    const run = (review: boolean) => execFileSync(process.execPath, [...common, ...(review ? ['--review'] : []), '--root', root], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    expect(() => run(true)).toThrow();
    commit();
    expect(JSON.parse(run(true))).toMatchObject({ status: 'passed', mode: 'review', automaticReleaseReady: false });
    expect(() => run(false)).toThrow();
  });
  it('CLI refuses an uncommitted candidate, then accepts the same clean committed tree', async () => {
    await save();
    // tsx uses Node's deprecated loader API; production runs compiled JS.
    const args = ['--disable-warning=DEP0205', '--import', 'tsx', resolve('src/entrypoints/release-plan.ts'), '--root', root];
    let errorText = '';
    try { execFileSync(process.execPath, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch (error) { errorText = String((error as { stderr: string }).stderr); }
    expect(JSON.parse(errorText).code).toBe('RELEASE_PLAN_WORKTREE_DIRTY');
    commit();
    expect(JSON.parse(execFileSync(process.execPath, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })).status).toBe('passed');
    await put('src/new-uncommitted.ts', 'export const hidden = true;');
    expect(() => execFileSync(process.execPath, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })).toThrow();
  });
});
