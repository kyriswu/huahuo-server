import { describe, expect, it } from 'vitest';
// @ts-expect-error Release tooling uses dependency-free JavaScript.
import { prepareMainRelease, requestedByOwner } from '../../scripts/release/main-release-readiness.mjs';
// @ts-expect-error Release tooling uses dependency-free JavaScript.
import { verifyProductionSource, verifyProductionTarget } from '../../scripts/release/production-source.mjs';
const repo = 'kyriswu/huahuo-server', sha = 'a'.repeat(40);
const run = () => ({ id: 17, path: '.github/workflows/release-smoke-check.yml', head_sha: sha, head_branch: 'main', event: 'push', status: 'completed', conclusion: 'success', head_repository: { full_name: repo } });
const context = () => ({ repository: repo, eventName: 'workflow_run', ref: 'refs/heads/main', controlSha: sha, trigger: run() });
const plan = () => ({ version: 1, id: 'ready-main', baseRevision: 'b'.repeat(40), services: ['api-server'], database: { migrations: [] }, configuration: { changes: [{ key: 'PUBLIC_FEATURE', secretValue: 'synthetic-private-detail' }] } });
const read = async (path: string) => path.startsWith('/actions/runs/') ? run() : { ref: 'refs/heads/main', object: { type: 'commit', sha } };
it('requires the exact Owner publish merge before requesting production', async () => {
  const base = 'b'.repeat(40), head = 'c'.repeat(40);
  const commit = { sha, parents: [{ sha: base }, { sha: head }],
    message: 'Huahuo Harness · 合并并发布 #42\n\nmain ' + base + '\nhead ' + head + '\n' };
  const pr = { number: 42, merged: true, merged_by: { id: 5120703 }, merge_commit_sha: sha,
    base: { ref: 'main', sha: base, repo: { full_name: repo } }, head: { sha: head, repo: { full_name: repo } } };
  const check = (entry = commit, pull = pr) => requestedByOwner(sha, async (path: string) => {
    if (path === '/git/commits/' + sha) return entry;
    if (path === '/pulls/42') return pull;
    throw Error('unexpected API');
  });
  expect(await check()).toBe(true);
  for (const message of ['Huahuo Harness · 仅合并', 'Merge pull request #42', 'PR title\n\n' + commit.message]) {
    expect(await check({ ...commit, message })).toBe(false);
  }
  expect(await check({ ...commit, parents: [{ sha: head }, { sha: base }] })).toBe(false);
  expect(await check(commit, { ...pr, merged_by: { id: 1 } })).toBe(false);
  expect(await check(commit, { ...pr, merge_commit_sha: head })).toBe(false);
  expect(await check(commit, { ...pr, base: { ...pr.base, ref: 'test' } })).toBe(false);
});

describe('main readiness without production access', () => {
  it('prepares the exact main candidate while keeping production uninitialized and omitting values', async () => {
    const result = await prepareMainRelease(context(), plan(), read);
    expect(result).toMatchObject({ status: 'prepared', sha, productionConnected: false, productionBaseline: null, productionDeployment: 'not-executed', configurationKeys: ['PUBLIC_FEATURE'] });
    expect(JSON.stringify(result)).not.toContain('synthetic-private-detail');
  });
  it('refuses manual dispatch even when the current main commit has a successful push CI', async () => {
    const manual = { ...context(), eventName: 'workflow_dispatch' };
    const readManual = async (path: string) => path.startsWith('/actions/workflows/')
      ? { workflow_runs: [run()] }
      : read(path);
    await expect(prepareMainRelease(manual, plan(), readManual)).rejects.toThrow('MAIN_RELEASE_PREPARATION_FAILED');
  });
  it('skips stale main CI without touching a server', async () => {
    const c = context(); c.trigger.head_sha = 'c'.repeat(40);
    await expect(prepareMainRelease(c, plan(), async () => { throw Error('unexpected API'); })).resolves.toEqual({ status: 'skipped', reason: 'main-moved' });
  });
  it('refuses failed or test-branch CI and never prepares production deployment', async () => {
    for (const patch of [{ conclusion: 'failure' }, { head_branch: 'test' }, { event: 'pull_request' }]) {
      const c = context(); Object.assign(c.trigger, patch);
      await expect(prepareMainRelease(c, plan(), read)).rejects.toThrow();
    }
  });
  it('checks the exact CI run returned by GitHub', async () => {
    await expect(prepareMainRelease(context(), plan(), async () => ({ ...run(), id: 18 }))).rejects.toThrow('MAIN_RELEASE_PREPARATION_FAILED');
  });
});

describe('production release after approval', () => {
  const env = {
    GITHUB_SHA: sha, GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '1',
    PRODUCTION_RELEASE_SHA: sha, PRODUCTION_ACK_INSTANCE_ID: 'i-productionfixture',
    PRODUCTION_ACK_COMMAND_ID: 'c-productionfixture',
    PRODUCTION_ACK_ROLE_ARN: 'acs:ram::1472289886746775:role/huahuo-server-production-ack-release',
  };
  const claims = {
    iss: 'https://token.actions.githubusercontent.com', aud: 'sts.aliyuncs.com',
    sub: 'repo:kyriswu@5120703/huahuo-server@1415659399:environment:production',
    repository: repo, ref: 'refs/heads/main', event_name: 'workflow_run', sha,
    run_id: '123', run_attempt: '1', workflow_ref: repo + '/.github/workflows/main-release-readiness.yml@refs/heads/main',
  };
  it('requires production identity, fixed targets and this run', () => {
    expect(() => verifyProductionTarget(env, claims)).not.toThrow();
    for (const change of [{ PRODUCTION_ACK_INSTANCE_ID: 'i-2zeaydxol26pp3dxg1ak' },
      { PRODUCTION_ACK_COMMAND_ID: 'c-bj074uq1agoe4g0' }, { GITHUB_RUN_ATTEMPT: '2' }, { PRODUCTION_RELEASE_SHA: 'c'.repeat(40) }]) {
      expect(() => verifyProductionTarget({ ...env, ...change }, claims)).toThrow('PRODUCTION_TARGET_NOT_VERIFIED');
    }
    for (const change of [{ sub: claims.sub.replace('production', 'test') }, { run_id: '124' }, { event_name: 'workflow_dispatch' }]) {
      expect(() => verifyProductionTarget(env, { ...claims, ...change })).toThrow('PRODUCTION_OIDC_NOT_VERIFIED');
    }
  });
  it('rechecks the exact main CI and blocks incompatible or stale plans', async () => {
    const candidate = { ...plan(), smoke: 'authenticated', compatibility: { api: true, database: true, tasks: true, configuration: true },
      rollout: { mode: 'automatic', steps: 'check', impact: 'web', recovery: 'previous image' } };
    const readPlan = async (path: string) => {
      if (path !== '/contents/scripts/release/plan.json?ref=' + sha) return read(path);
      const data = Buffer.from(JSON.stringify(candidate));
      return { type: 'file', path: 'scripts/release/plan.json', encoding: 'base64', size: data.length, content: data.toString('base64') };
    };
    await expect(verifyProductionSource(context(), candidate, readPlan)).resolves.toMatchObject({ status: 'prepared', sha });
    await expect(verifyProductionSource(context(), { ...candidate, smoke: 'health' }, readPlan))
      .rejects.toThrow('PRODUCTION_AUTHENTICATED_SMOKE_REQUIRED');
    candidate.compatibility.database = false;
    await expect(verifyProductionSource(context(), candidate, readPlan)).rejects.toThrow('PRODUCTION_PLAN_BLOCKED');
    const stale = context(); stale.trigger.head_sha = 'b'.repeat(40);
    await expect(verifyProductionSource(stale, candidate, readPlan)).rejects.toThrow('PRODUCTION_MAIN_MOVED');
  });
});
