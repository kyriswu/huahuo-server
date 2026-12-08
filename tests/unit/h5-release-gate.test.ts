import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import type { ReleasePlan } from '../../src/release/plan.js';

let root: string;
let plan: ReleasePlan;
const h5Env = { APP_ENV: 'test', SERVICE_ROLE: 'h5', H5_PUBLIC_BASE_URL: 'https://h5-test.hzkeyouxiang.cn' };
const args = ['--disable-warning=DEP0205', '--import', createRequire(import.meta.url).resolve('tsx'),
  resolve('src/entrypoints/release-gate.ts')];
async function run(mode = 'config', variables: NodeJS.ProcessEnv = {}) {
  await writeFile(join(root, 'scripts/release/plan.json'), JSON.stringify(plan));
  const result = spawnSync(process.execPath, [...args, mode], {
    cwd: root, env: { PATH: process.env.PATH, ...h5Env, ...variables }, encoding: 'utf8', timeout: 10000,
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe('H5 through the common release gate (local process and files, no backend credentials)', () => {
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'huahuo-h5-release-gate-'));
    await mkdir(join(root, 'scripts/release/changes/h5-gate'), { recursive: true });
    await mkdir(join(root, 'dist/h5-ui'), { recursive: true });
    await writeFile(join(root, 'dist/h5-ui/index.html'), '<!doctype html><title>H5 fixture</title>');
    plan = { version: 1, id: 'h5-gate', baseRevision: '1'.repeat(40), services: ['h5'],
      database: { migrations: [], verifySql: null, dataChange: { mode: 'none', reason: '' } },
      configuration: { mode: 'reuse', changes: [], reviewedFiles: [] }, dependencies: [],
      backfill: { required: false, reference: null }, compatibility: { database: true, api: true, tasks: true, configuration: true }, smoke: 'health' };
  });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  it('returns the same strict result without database, Redis, or provider configuration', async () => {
    const result = await run();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toBe('');
    expect(JSON.parse(result.stdout)).toEqual({ status: 'passed', stage: 'config', role: 'h5',
      automaticReleaseReady: true, result: { checkCount: 0 } });
  });
  it.each(['database', 'api', 'tasks', 'configuration'] as const)('reports incompatible %s as ineligible for automatic release', async key => {
    plan.compatibility[key] = false;
    const result = await run();
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).automaticReleaseReady).toBe(false);
  });
  it('enforces the plan required keys for H5 even when the application has a default', async () => {
    plan.configuration = { mode: 'candidate', reviewedFiles: [], changes: [
      { key: 'PORT', operation: 'add', roles: ['h5'], required: true, hasDefault: false },
    ] };
    const missing = await run();
    expect(missing.status).toBe(1);
    expect(JSON.parse(missing.stderr)).toEqual({ status: 'failed', code: 'RELEASE_CONFIGURATION_MISSING' });
    expect((await run('config', { PORT: '3000' })).status).toBe(0);
  });
  it('runs the reviewed value assertions for H5 and suppresses private failure details', async () => {
    plan.configuration.verifyFile = 'scripts/release/changes/h5-gate/verify-config.mjs';
    await writeFile(join(root, plan.configuration.verifyFile), `if (process.env.SERVICE_ROLE !== 'h5' || process.env.PORT !== '3000') { console.error('synthetic-private-value'); throw Error('synthetic-private-error'); }`);
    const rejected = await run('config', { PORT: '3001' });
    expect(rejected.status).toBe(1);
    expect(rejected.stdout).toBe('');
    expect(JSON.parse(rejected.stderr)).toEqual({ status: 'failed', code: 'RELEASE_CONFIGURATION_ASSERTION_FAILED' });
    const accepted = await run('config', { PORT: '3000' });
    expect(accepted.status, accepted.stderr).toBe(0);
    expect(JSON.parse(accepted.stdout).result).toEqual({ checkCount: 1 });
  });
  it('requires the built H5 index before deployment', async () => {
    await rm(join(root, 'dist/h5-ui/index.html'));
    const result = await run();
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stderr)).toEqual({ status: 'failed', code: 'RELEASE_H5_ASSETS_MISSING' });
  });
  it('still validates the H5 application configuration without leaking its value', async () => {
    const result = await run('config', { H5_PUBLIC_BASE_URL: 'https://private-value.invalid/path' });
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stderr)).toEqual({ status: 'failed', code: 'INVALID_CONFIG:H5' });
  });
  it('retains the production authenticated smoke requirement', async () => {
    const result = await run('config', { APP_ENV: 'production' });
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stderr)).toEqual({ status: 'failed', code: 'RELEASE_AUTHENTICATED_SMOKE_REQUIRED' });
    plan.smoke = 'authenticated';
    expect((await run('config', { APP_ENV: 'production' })).status).toBe(0);
  });
  it.each(['db-preflight', 'db-verify', 'runtime', 'external'])('rejects the backend-only %s stage', async mode => {
    const result = await run(mode);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(JSON.parse(result.stderr)).toEqual({ status: 'failed', code: 'RELEASE_ROLE_STAGE_INVALID' });
  });
});
