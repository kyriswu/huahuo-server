import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
// @ts-expect-error Release tooling uses dependency-free JavaScript.
import { candidateTree, preparePromotion, propose, releaseEvidence } from '../../scripts/release/promote-test.mjs';

const repo = { id: 1415659399, full_name: 'kyriswu/huahuo-server' };
const main = 'a'.repeat(40), test = 'b'.repeat(40), tree = 'c'.repeat(40), sha = 'd'.repeat(40);
const branch = `promotion/server-${test.slice(0, 12)}-${main.slice(0, 12)}`;
const step = (name: string) => ({ name, conclusion: 'success' });
const ref = (name: string, value: string) => ({ ref: 'refs/heads/' + name, object: { sha: value, type: 'commit' } });
const receipt = { runId: 22, sha: test, services: ['h5'] };
const build = () => ({ tree, baseTree: main, entries: [{ path: 'h5-ui/index.html', type: 'blob', mode: '100644', sha }] });

function fixture() {
  const common = { repository: repo, head_repository: repo, run_attempt: 1, status: 'completed', conclusion: 'success' };
  const ci = { ...common, id: 11, event: 'push', head_sha: test, head_branch: 'test',
    path: '.github/workflows/release-smoke-check.yml', updated_at: '2026-01-01T00:01:00Z' };
  const run = { ...common, id: 22, event: 'workflow_run', head_sha: main, head_branch: 'main', created_at: '2026-01-01T00:02:00Z',
    path: '.github/workflows/test-server-release.yml', display_title: '测试环境更新 · ' + test + ' · CI 11' };
  const context = { repository: repo.full_name, eventName: 'workflow_run', ref: 'refs/heads/main', controlSha: main, trigger: { ...run } };
  const deploy = { name: '部署到测试 K8S 集群', id: 33, run_id: 22, run_attempt: 1, head_sha: main, head_branch: 'main', conclusion: 'success',
    steps: ['执行部署并核对测试 K8S 集群回执', '发布候选 · ' + test, '部署回执 · 1750000000:1750000040:h5',
      '集群回执 · server · ' + test + ' · sha256:' + 'e'.repeat(64), '集群已更新 · ' + test].map(step) };
  const check = { ...deploy, name: '核对已部署版本的公网入口', steps: [
    step('已验收部署 · server · 22 · ' + test), step('发布成功 · ' + test),
  ] };
  const data: Record<string, unknown> = {
    '/git/ref/heads/main': ref('main', main), '/git/ref/heads/test': ref('test', test),
    '/deployments?environment=test&per_page=50&page=1': [{ id: 44, environment: 'test', ref: 'main', sha: main,
      performed_via_github_app: { slug: 'github-actions' } }],
    '/deployments/44/statuses?per_page=100': [{ state: 'success', log_url: 'https://github.com/kyriswu/huahuo-server/actions/runs/22/job/33' }],
    '/actions/runs/22': run, '/actions/jobs/33': deploy, '/actions/runs/11': ci,
    '/actions/runs/22/attempts/1/jobs?per_page=100': { total_count: 2, jobs: [deploy, check] },
    '/actions/runs/11/attempts/1/jobs?per_page=100': { total_count: 1, jobs: [
      { name: 'Server CI', conclusion: 'success', head_sha: test, run_attempt: 1, run_id: 11 },
    ] },
    ['/pulls?state=all&base=main&head=kyriswu:' + branch + '&per_page=1']: [],
    ['/git/matching-refs/heads/' + branch]: [],
  };
  const read = async (key: string) => {
    if (!(key in data)) throw Error('Unexpected read ' + key);
    return data[key];
  };
  const writes: string[] = [];
  const post = async (path: string, body: Record<string, unknown>) => {
    writes.push(path);
    if (path === '/git/trees') return { sha: tree };
    if (path === '/git/commits') {
      expect(body.parents).toEqual([main, test]);
      return { sha };
    }
    if (path === '/git/refs') {
      expect(body).toEqual({ ref: 'refs/heads/' + branch, sha });
      data['/git/ref/heads/' + branch] = ref(branch, sha);
      return {};
    }
    if (path === '/pulls') {
      expect(body).toMatchObject({ head: branch, base: 'main' });
      return { number: 99, head: { sha }, base: { sha: main } };
    }
    throw Error('Unexpected write ' + path);
  };
  return { context, read, post, data, writes, ci, run, check, deploy };
}

describe('test to main proposals', () => {
  it('binds the server receipt to its public check and opens only a PR', async () => {
    const { context, read, post, writes } = fixture();
    const plan = await preparePromotion(context, read, build);
    expect(plan).toMatchObject({ status: 'ready', ci: 11, runId: 22, services: ['h5'], branch });
    expect(await propose(context, plan, read, post)).toMatchObject({ status: 'created', number: 99 });
    expect(writes).toEqual(['/git/trees', '/git/commits', '/git/refs', '/pulls']);
  });

  it('keeps manual runs read-only and skips already merged or stale versions', async () => {
    const { context, read, data, post, writes } = fixture();
    expect((await preparePromotion(context, read, () => null)).status).toBe('already-synced');
    const plan = await preparePromotion(context, read, build);
    await expect(propose({ ...context, eventName: 'workflow_dispatch' }, plan, read, post)).rejects.toThrow('PROPOSAL_ONLY');
    data['/git/ref/heads/test'] = ref('test', sha);
    expect((await preparePromotion(context, read, build)).status).toBe('no-current-deployment');
    data['/git/ref/heads/main'] = ref('main', sha);
    expect((await preparePromotion(context, read, build)).status).toBe('main-moved');
    expect(writes).toEqual([]);
  });

  it.each(['fork', 'wrong-ci', 'failed', 'newer-ci', 'attempt', 'skipped', 'missing-ack', 'other-run', 'incomplete'])('rejects %s evidence', async kind => {
    const { context, read, ci, run, check, deploy, data } = fixture();
    if (kind === 'fork') ci.head_repository = { ...repo, id: 1 };
    if (kind === 'wrong-ci') ci.head_sha = main;
    if (kind === 'failed') ci.conclusion = 'failure';
    if (kind === 'newer-ci') ci.updated_at = '2026-01-02T00:01:00Z';
    if (kind === 'attempt') run.run_attempt++;
    if (kind === 'missing-ack') deploy.steps[3]!.conclusion = 'skipped';
    if (kind === 'skipped') check.steps[1]!.conclusion = 'skipped';
    if (kind === 'other-run') check.steps[0] = step('已验收部署 · server · 23 · ' + test);
    if (kind === 'incomplete') data['/actions/runs/11/attempts/1/jobs?per_page=100'] = { total_count: 3, jobs: [] };
    await expect(releaseEvidence(read, receipt, context.trigger)).rejects.toThrow('PROMOTION_');
  });

  it.each(['open', 'closed'])('leaves a previously %s PR alone', async state => {
    const { context, read, data } = fixture();
    data['/pulls?state=all&base=main&head=kyriswu:' + branch + '&per_page=1'] = [{ number: 42, state }];
    expect(await preparePromotion(context, read, build)).toMatchObject({ number: 42, status: state === 'closed' ? 'closed-pr' : 'existing-pr' });
  });

  it('stops before creating refs on drift or a mismatched remote tree', async () => {
    const { context, read, post, writes, data } = fixture();
    const plan = await preparePromotion(context, read, build);
    await expect(propose(context, plan, read, async () => ({ sha: test }))).rejects.toThrow('TREE_MISMATCH');
    data['/git/ref/heads/main'] = ref('main', sha);
    await expect(propose(context, plan, read, post)).rejects.toThrow('REF_MOVED');
    expect(writes).toEqual(['/git/trees', '/git/commits']);
  });

  it('does not overwrite a colliding proposal branch', async () => {
    const { context, read, post, writes, data } = fixture();
    const plan = await preparePromotion(context, read, build);
    data['/git/matching-refs/heads/' + branch] = [ref(branch, sha)];
    data['/git/commits/' + sha] = { tree: { sha: tree }, parents: [{ sha: main }] };
    await expect(propose(context, plan, read, post)).rejects.toThrow('BRANCH_COLLISION');
    expect(writes).toEqual([]);
  });

  it('uses Git to preserve main controls, including file additions and removals', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'promotion-'));
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
      '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8', cwd });
    const commit = () => {
      git('add', '.');
      git('commit', '-qm', 'fixture');
      return git('rev-parse', 'HEAD').trim();
    };
    try {
      git('init', '-q', '-b', 'main');
      writeFileSync(join(cwd, 'old'), 'remove');
      const base = commit();
      writeFileSync(join(cwd, 'AGENTS.md'), 'main policy');
      const control = commit();
      git('switch', '-qc', 'test', base);
      writeFileSync(join(cwd, 'new'), 'add');
      rmSync(join(cwd, 'old'));
      const target = commit();
      const plan = candidateTree(control, target, git);
      expect(plan.entries).toEqual([{ type: 'blob', mode: '100644', path: 'new', sha: git('rev-parse', 'HEAD:new').trim() },
        { type: 'blob', mode: '100644', path: 'old', sha: null }]);
      expect(git('show', plan.tree + ':AGENTS.md')).toBe('main policy');
      expect(candidateTree(control, base, git)).toBeNull();
      writeFileSync(join(cwd, '.gitattributes'), 'foo text');
      expect(() => candidateTree(control, commit(), git)).toThrow('CONTROL_OR_OVERLAP');
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('keeps the App out of preview and excludes production, approval and merge actions', () => {
    const workflow = readFileSync('.github/workflows/promote-test.yml', 'utf8');
    expect(workflow).toContain("vars.SERVER_PROMOTION_ENABLED == 'true'");
    expect(workflow).toContain("github.event_name == 'workflow_run' && github.ref == 'refs/heads/main'");
    expect(workflow).toContain('environment: server-promotion');
    expect(workflow.split('  propose:')[0]).not.toContain('secrets.');
    expect(workflow).not.toMatch(/production|id-token:|pull_request_target|gh pr merge|--auto|allow-auto-merge/i);
    expect(readFileSync('scripts/release/promote-test.mjs', 'utf8')).not.toMatch(/\/merge['`"]|\/reviews|enablePullRequestAutoMerge/);
  });
});
