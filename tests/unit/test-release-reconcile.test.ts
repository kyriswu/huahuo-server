import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error Protected release tools run directly in Node.
import { checkMainPlans, reconcileTestRelease, resolveTestReleaseTrigger } from '../../scripts/release/test-release-trigger.mjs';
// @ts-expect-error Protected release tools run directly in Node.
import { readAppliedReleases, verifyAppliedTarget, verifyUnsubmittedRetry } from '../../scripts/release/test-release-history.mjs';

const repo = 'kyriswu/huahuo-server';
const planFile = 'scripts/release/plan.json';
const control = 'e'.repeat(40);
const digest = 'sha256:' + 'f'.repeat(64);
const directories: string[] = [];
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });

function history() {
  const root = mkdtempSync(join(tmpdir(), 'test-release-range-'));
  directories.push(root);
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'test');
  git('config', 'user.name', 'Release Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  const entries = new Map<string, { number: number; paths: string[] }>();
  function commit(files: Record<string, string>) {
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), text);
    }
    git('add', '.');
    git('-c', 'commit.gpgsign=false', 'commit', '-qm', String(entries.size + 1));
    const sha = git('rev-parse', 'HEAD');
    entries.set(sha, { number: entries.size + 1, paths: Object.keys(files) });
    return sha;
  }
  function plan(base: string, roles: string[], id: string, migrations: string[] = []) {
    return JSON.stringify({ version: 1, baseRevision: base, services: roles, id, database: { migrations },
      compatibility: { database: true, api: true, tasks: true, configuration: true } });
  }
  const base = commit({ [planFile]: plan('0'.repeat(40), ['worker'], 'baseline'), 'services/voiceprint/app.py': 'base' });
  async function read(path: string) {
    const sha = path.match(/^\/commits\/([a-f0-9]{40})\/pulls\?/)?.[1];
    const entry = sha ? entries.get(sha) : [...entries.values()].find(item => path.split('/')[2] === String(item.number));
    if (!entry) throw Error('fixture has no such PR');
    const merge = [...entries].find(([, value]) => value === entry)?.[0];
    const pr = { number: entry.number, merged: true, merged_at: '2026-01-01T00:00:00Z', merge_commit_sha: merge,
      base: { ref: 'test', repo: { full_name: repo } }, head: { repo: { full_name: repo } }, changed_files: entry.paths.length };
    if (sha) return [pr];
    return path.includes('/files?') ? entry.paths.map(filename => ({ filename, status: 'modified' })) : pr;
  }
  async function decide(target: string, applied = base, options: { voice?: string; verified?: boolean; direct?: boolean; voiceIntent?: boolean } = {}) {
    const state = { server: { lane: 'server', sha: applied, runId: 31, verified: options.verified ?? true },
      voiceprint: { lane: 'voiceprint', sha: options.voice ?? base, verified: true, runId: 32 } };
    const intent = options.voiceIntent ? { deploy: true, lane: 'voiceprint', reason: 'independent-voiceprint-service' }
      : options.direct ? { deploy: true, reason: 'reviewed-release-plan' } : { deploy: false, reason: 'no-application-change' };
    return reconcileTestRelease({ expectedTargetSha: target }, intent, read, root, async () => state);
  }
  return { commit, plan, base, decide, root, read };
}

describe('release decisions from the actual environment and first-parent Git history', () => {
  it('catches up a Worker change when a following docs/CI merge supersedes its candidate', async () => {
    const h = history();
    const worker = h.commit({ [planFile]: h.plan(h.base, ['worker'], 'worker-change'), 'src/worker.ts': 'new' });
    const docs = h.commit({ 'docs/release.md': 'docs', '.github/workflows/release-smoke-check.yml': 'CI' });
    await expect(h.decide(docs)).resolves.toMatchObject({ deploy: true, lane: 'server' });
    await expect(h.decide(docs, worker)).resolves.toEqual({ deploy: false, reason: 'no-application-change' });
    await expect(h.decide(docs, worker, { verified: false })).resolves.toMatchObject({ deploy: false, publicSha: worker, publicRun: 31 });
    await expect(h.decide(worker, docs)).rejects.toThrow('HISTORY_UNVERIFIED');
  });
  it('resolves a docs-only push through the workflow entry with real Git history and a native deployment receipt', async () => {
    const h = history();
    h.commit({ [planFile]: h.plan(h.base, ['worker'], 'worker-change'), 'src/worker.ts': 'new' });
    const target = h.commit({ 'docs/notes.md': 'release notes' });
    const applied = deploymentFixture(h.base);
    const other = applied.job.steps.find(step => step.name.startsWith('另一服务已验收'));
    if (!other) throw Error('missing fixture checkpoint');
    other.name = '另一服务已验收 · voiceprint · ' + h.base;
    const trigger = { id: 17, path: '.github/workflows/release-smoke-check.yml', head_sha: target, head_branch: 'test',
      event: 'push', status: 'completed', conclusion: 'success', head_repository: { full_name: repo } };
    const ctx = { repository: repo, ref: 'refs/heads/main', controlSha: control, expectedTargetSha: target, eventName: 'workflow_run', trigger };
    const read = async (url: string) => {
      const path = url.replace('https://api.github.com/repos/' + repo, '');
      if (path.startsWith('/git/ref/heads/')) return { ref: 'refs/heads/' + path.split('/').at(-1),
        object: { type: 'commit', sha: path.endsWith('/main') ? control : target } };
      if (path.startsWith('/actions/workflows/release-smoke-check.yml/runs?')) return { workflow_runs: [trigger] };
      if (path.startsWith('/contents/')) {
        const bytes = readFileSync(join(h.root, planFile));
        return { type: 'file', path: planFile, encoding: 'base64', size: bytes.length, content: bytes.toString('base64') };
      }
      return path.startsWith('/commits/') || path.startsWith('/pulls/') ? h.read(path) : applied.read(path);
    };
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(h.root);
    try {
      await expect(resolveTestReleaseTrigger(ctx, 'offline', async (url: string) => ({ ok: true, json: () => read(url) })))
        .resolves.toMatchObject({ deploy: true, targetSha: target, lane: 'server', automaticReleaseReady: true });
    } finally { cwd.mockRestore(); }
  });
  it('requires the union of pending roles and migrations and checks the actual base after A deploys', async () => {
    const h = history();
    const worker = h.commit({ [planFile]: h.plan(h.base, ['worker'], 'worker'), 'src/worker.ts': 'one' });
    const api = h.commit({ [planFile]: h.plan(h.base, ['api-server'], 'api'), 'src/api.ts': 'two' });
    await expect(h.decide(api, h.base, { direct: true })).rejects.toThrow('CUMULATIVE_PLAN_REQUIRED');
    await expect(h.decide(api, worker, { direct: true })).rejects.toThrow('CUMULATIVE_PLAN_REQUIRED');
    const reviewed = h.commit({ [planFile]: h.plan(h.base, ['api-server', 'worker'], 'combined', ['0002_items.sql']) });
    await expect(h.decide(reviewed, h.base, { direct: true })).resolves.toMatchObject({ deploy: true, lane: 'server' });
    const missing = h.commit({ [planFile]: h.plan(h.base, ['api-server', 'worker'], 'missing-sql') });
    await expect(h.decide(missing, h.base, { direct: true })).rejects.toThrow('CUMULATIVE_PLAN_REQUIRED');
  });
  it('checks pending services on main and test until the deployment base advances', async () => {
    const h = history();
    h.commit({ [planFile]: h.plan(h.base, ['worker'], 'worker'), 'src/worker.ts': 'one' });
    const api = h.plan(h.base, ['api-server'], 'api');
    const target = h.commit({ [planFile]: api, 'src/api.ts': 'two' });
    expect(() => checkMainPlans(JSON.parse(api), h.root)).toThrow('CUMULATIVE_PLAN_REQUIRED');
    await expect(h.decide(target, h.base, { direct: true })).rejects.toThrow('CUMULATIVE_PLAN_REQUIRED');

    const both = h.plan(h.base, ['worker', 'api-server'], 'combined');
    h.commit({ [planFile]: both });
    expect(() => checkMainPlans(JSON.parse(both), h.root)).not.toThrow();
    const deployed = history();
    const worker = deployed.commit({ [planFile]: deployed.plan(deployed.base, ['worker'], 'worker'), 'src/worker.ts': 'one' });
    const afterDeploy = deployed.plan(worker, ['api-server'], 'api-after-worker');
    const next = deployed.commit({ [planFile]: afterDeploy, 'src/api.ts': 'two' });
    expect(() => checkMainPlans(JSON.parse(afterDeploy), deployed.root)).not.toThrow();
    await expect(deployed.decide(next, worker, { direct: true })).resolves.toMatchObject({ deploy: true });
  });
  it('drops services when the earlier change was fully reverted before rollout', async () => {
    const reverted = history();
    reverted.commit({ [planFile]: reverted.plan(reverted.base, ['worker'], 'worker'), 'src/worker.ts': 'one' });
    const combined = reverted.plan(reverted.base, ['worker', 'api-server'], 'combined');
    reverted.commit({ [planFile]: combined, 'src/api.ts': 'two' });
    rmSync(join(reverted.root, 'src/worker.ts'));
    const finalPlan = reverted.plan(reverted.base, ['api-server'], 'api');
    const final = reverted.commit({ [planFile]: finalPlan });
    expect(() => checkMainPlans(JSON.parse(finalPlan), reverted.root)).not.toThrow();
    await expect(reverted.decide(final, reverted.base, { direct: true })).resolves.toMatchObject({ deploy: true });
  });
  it('stops when unplanned runtime code follows the last review, even behind another docs merge', async () => {
    const h = history();
    h.commit({ [planFile]: h.plan(h.base, ['worker'], 'worker'), 'src/worker.ts': 'one' });
    h.commit({ 'src/worker.ts': 'unreviewed' });
    const docs = h.commit({ 'docs/a.md': 'later' });
    await expect(h.decide(docs)).rejects.toThrow('PLAN_UPDATE_REQUIRED');
  });
  it('carries a reviewed Worker plan through a verified workflow title change and a later docs merge', async () => {
    const h = history(), workflow = '.github/workflows/release-smoke.yml';
    const before = h.commit({ [workflow]: 'name: Old\n' });
    h.commit({ [planFile]: h.plan(before, ['worker'], 'worker'), 'src/worker.ts': 'one' });
    h.commit({ [workflow]: 'name: New\n' });
    const target = h.commit({ 'docs/notes.md': 'later' });
    const read = async (path: string) => {
      const response = await h.read(path);
      if (path.includes('/files?') && Array.isArray(response)) return response.map(file =>
        'filename' in file && file.filename === workflow
          ? { ...file, additions: 1, deletions: 1, patch: '-name: Old\n+name: New' } : file);
      return response;
    };
    const state = async () => ({ server: { lane: 'server', sha: before, verified: true },
      voiceprint: { lane: 'voiceprint', sha: before, verified: true } });
    await expect(reconcileTestRelease({ expectedTargetSha: target }, { deploy: false }, read, h.root, state))
      .resolves.toMatchObject({ deploy: true, lane: 'server' });
  });
  it('retains an earlier maintenance window, configuration change and authenticated acceptance across pending plans', async () => {
    const h = history();
    const basePlan = JSON.parse(h.plan(h.base, ['worker'], 'worker'));
    const earlier = { ...basePlan, smoke: 'authenticated', rollout: { mode: 'maintenance' },
      configuration: { mode: 'candidate', changes: [{ key: 'FIXTURE', roles: ['worker'], operation: 'change', required: true }] } };
    h.commit({ [planFile]: JSON.stringify(earlier), 'src/worker.ts': 'one' });
    const dropped = h.commit({ [planFile]: JSON.stringify({ ...basePlan, smoke: 'health', rollout: { mode: 'automatic' } }) });
    await expect(h.decide(dropped, h.base, { direct: true })).rejects.toThrow('CUMULATIVE_PLAN_REQUIRED');
    const reviewed = h.commit({ [planFile]: JSON.stringify({ ...earlier, id: 'cumulative' }) });
    await expect(h.decide(reviewed, h.base, { direct: true })).resolves.toMatchObject({ deploy: true, lane: 'server' });
  });
  it('keeps independent voiceprint and Server checkpoints and reports outstanding work', async () => {
    const h = history();
    const voice = h.commit({ 'services/voiceprint/app.py': 'new voice' });
    const worker = h.commit({ [planFile]: h.plan(h.base, ['worker'], 'worker'), 'src/worker.ts': 'one' });
    await expect(h.decide(worker, h.base, { direct: true })).resolves.toMatchObject({ deploy: true, lane: 'server', pendingLane: 'voiceprint' });
    await expect(h.decide(worker, worker)).rejects.toThrow('VOICEPRINT_UPDATE_PENDING');
    await expect(h.decide(worker, worker, { voice })).resolves.toMatchObject({ deploy: false });
    await expect(h.decide(voice, h.base, { voiceIntent: true })).resolves.toMatchObject({ deploy: true, lane: 'voiceprint' });
  });
});

function deploymentFixture(sha: string, { confirmed = true, remote = 'success', id = 70, runId = 44, jobId = 52 } = {}) {
  const step = (name: string, conclusion = 'success') => ({ name, conclusion });
  const job = { id: jobId, run_id: runId, run_attempt: 1, status: 'completed', head_branch: 'main', head_sha: control,
    steps: [step('发布候选 · ' + sha), step('发布服务 · server'), step('执行部署并核对测试 K8S 集群回执', remote),
      step('集群回执 · server · ' + sha + ' · ' + digest), step('另一服务已验收 · voiceprint · ' + 'd'.repeat(40)),
      ...(confirmed ? [step('发布成功 · ' + sha)] : [])] };
  const repository = { id: 1415659399, full_name: repo };
  const run = { id: runId, run_attempt: 1, status: 'completed', repository, head_repository: repository, head_sha: control, head_branch: 'main',
    path: '.github/workflows/test-server-release.yml', event: 'workflow_run' };
  const deployment = { id, sha: control, ref: 'main', environment: 'test', performed_via_github_app: { slug: 'github-actions' } };
  const read = async (path: string) => {
    if (path.startsWith('/deployments?')) return [deployment];
    if (path.startsWith('/deployments/' + id + '/statuses?')) return [{ state: 'success', log_url: 'https://github.com/' + repo + '/actions/runs/' + runId + '/job/' + jobId }];
    if (path === '/actions/runs/' + runId) return run;
    if (path === '/actions/jobs/' + jobId) return job;
    throw Error('unexpected read: ' + path);
  };
  return { read, job, run, deployment };
}

describe('test environment receipts', () => {
  it('uses the verified business SHA instead of the control SHA or the optional timing step', async () => {
    const sha = 'a'.repeat(40);
    const { read, job } = deploymentFixture(sha);
    await expect(readAppliedReleases(read)).resolves.toMatchObject({ server: { sha, runId: 44, verified: true }, voiceprint: { sha: 'd'.repeat(40) } });
    await expect(verifyAppliedTarget(read, 'server', sha, 44)).resolves.toBeUndefined();
    await expect(verifyAppliedTarget(read, 'server', sha, 43)).rejects.toThrow('PUBLIC_TARGET_MOVED');
    job.head_sha = 'c'.repeat(40);
    await expect(readAppliedReleases(read)).rejects.toThrow('STATE_UNVERIFIED');
  });
  it('never converts an unconfirmed host call or failed public check into a clean skip', async () => {
    const sha = 'a'.repeat(40);
    await expect(readAppliedReleases(deploymentFixture(sha, { remote: 'cancelled' }).read)).rejects.toThrow('REMOTE_RESULT_PENDING');
    await expect(readAppliedReleases(deploymentFixture(sha, { confirmed: false }).read)).resolves.toMatchObject({ server: { sha, verified: false } });
    const active = deploymentFixture(sha, { remote: 'cancelled' });
    active.run.status = 'in_progress';
    await expect(readAppliedReleases(active.read, { inspectedRun: '44' })).rejects.toThrow('REMOTE_RESULT_PENDING');
  });
  it('requires exactly the terminal failed runs of one lane since its applied baseline', async () => {
    const baseline = deploymentFixture('a'.repeat(40));
    const first = deploymentFixture('b'.repeat(40), { id: 71, runId: 45, jobId: 53, remote: 'failure' });
    const latest = deploymentFixture('c'.repeat(40), { id: 72, runId: 46, jobId: 54, remote: 'failure' });
    const attempts = [latest, first, baseline];
    const read = (path: string) => {
      if (path.startsWith('/deployments?')) return attempts.map(attempt => attempt.deployment);
      const owner = attempts.find(({ deployment, job, run }) => path.startsWith('/deployments/' + deployment.id + '/')
        || path === '/actions/runs/' + run.id || path === '/actions/jobs/' + job.id);
      if (!owner) throw Error('unexpected read: ' + path);
      return owner.read(path);
    };
    await expect(readAppliedReleases(read, { inspectedRun: '45,46' })).resolves.toMatchObject({
      inspected: { runId: 46, sha: 'c'.repeat(40) }, server: { sha: 'a'.repeat(40), verified: true },
    });
    for (const inspectedRun of [undefined, '45', '46', '46,45,44']) {
      await expect(readAppliedReleases(read, { inspectedRun })).rejects.toThrow('REMOTE_RESULT_PENDING');
    }
    first.job.status = 'in_progress';
    await expect(readAppliedReleases(read, { inspectedRun: '46,45' })).rejects.toThrow('REMOTE_RESULT_PENDING');
    first.job.status = 'completed';
    first.job.steps[1]!.name = '发布服务 · voiceprint';
    await expect(readAppliedReleases(read, { inspectedRun: '46,45' })).rejects.toThrow('REMOTE_RESULT_PENDING');
  });
  it('looks past a pinned host stop before writes, and blocks on an unconfirmed stop from that same run', async () => {
    const base = 'a'.repeat(40), candidate = 'b'.repeat(40);
    const older = deploymentFixture(base), preempted = deploymentFixture(candidate, { confirmed: false, id: 71, runId: 45, jobId: 53 });
    preempted.job.steps = preempted.job.steps.filter(step => !step.name.startsWith('集群回执 ·') && !step.name.startsWith('另一服务已验收'));
    preempted.job.steps.push({ name: '写入前已停止 · ' + candidate, conclusion: 'success' });
    const read = (path: string) => {
      if (path.startsWith('/deployments?')) return [preempted.deployment, older.deployment];
      if (path.startsWith('/deployments/71/') || path === '/actions/runs/45' || path === '/actions/jobs/53') return preempted.read(path);
      return older.read(path);
    };
    await expect(readAppliedReleases(read)).resolves.toMatchObject({ server: { sha: base, verified: true } });
    preempted.job.steps.pop();
    await expect(readAppliedReleases(read)).rejects.toThrow('REMOTE_RESULT_PENDING');
  });
  it('reuses a protected checkpoint only for the same native deployment and its exact business SHA', async () => {
    const sha = 'a'.repeat(40), other = 'd'.repeat(40);
    const original = deploymentFixture(sha);
    original.job.steps = original.job.steps.filter(step => !step.name.startsWith('另一服务已验收'));
    let anchor = 70;
    const read = async (path: string) => {
      if (path.includes('/workflows/')) return { workflow_runs: [{ ...original.run, id: 45, conclusion: 'success' }] };
      if (path.startsWith('/actions/runs/45/')) return { total_count: 1, jobs: [{ ...original.job, run_id: 45,
        name: '核对测试发布条件', conclusion: 'success', steps: [{ name: `已核实测试基准 · ${anchor} · ${sha} · ${other}`, conclusion: 'success' }] }] };
      return original.read(path);
    };
    await expect(readAppliedReleases(read)).resolves.toMatchObject({ server: { sha }, voiceprint: { sha: other, verified: true } });
    anchor = 69;
    await expect(readAppliedReleases(read)).rejects.toThrow('STATE_UNVERIFIED');
  });
  it('recognizes a successful public-only recovery only for the original run, lane and SHA', async () => {
    const sha = 'a'.repeat(40), original = deploymentFixture(sha, { confirmed: false });
    let source = 43;
    const read = async (path: string) => {
      if (path.includes('/workflows/')) return { workflow_runs: [{ ...original.run, id: 45, conclusion: 'success' }] };
      if (path.startsWith('/actions/runs/45/')) return { total_count: 1, jobs: [{ ...original.job, run_id: 45,
        name: '核对已部署版本的公网入口', conclusion: 'success', steps: [{ name: `已验收部署 · server · ${source} · ${sha}`, conclusion: 'success' }] }] };
      return original.read(path);
    };
    await expect(readAppliedReleases(read)).resolves.toMatchObject({ server: { verified: false } });
    source = 44;
    await expect(readAppliedReleases(read)).resolves.toMatchObject({ server: { verified: true } });
  });
  it('blocks resubmission when a previous, possibly cancelled attempt reached the host', async () => {
    const batch = (conclusion: string) => async () => ({ total_count: 1, jobs: [{ run_id: 44, run_attempt: 1,
      steps: [{ name: '执行部署并核对测试 K8S 集群回执', conclusion }] }] });
    await expect(verifyUnsubmittedRetry(batch('cancelled'), '44', '2')).rejects.toThrow('REMOTE_RESULT_PENDING');
    await expect(verifyUnsubmittedRetry(batch('skipped'), '44', '2')).resolves.toBeUndefined();
  });
});
