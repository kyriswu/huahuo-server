import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { deliveryBranch, verifySource, verifyTasks, verifyTestPR } from '../../scripts/release/version-candidate.mjs';
import { readAppliedReleases } from '../../scripts/release/test-release-history.mjs';
import { existingPR, proposeVersion, sendVersion } from '../../scripts/release/version-promotion.mjs';

test('original release, mixed test, independent hotfix and a retry keep the original PR head', async (t) => {
  const here = process.cwd(),
    dir = mkdtempSync(join(tmpdir(), 'version-release-'));
  process.chdir(dir);
  t.after(() => {
    process.chdir(here);
    rmSync(dir, { recursive: true, force: true });
  });
  function git(...args) {
    return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  }
  const write = (path, s) => writeFileSync(join(dir, path), s);
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Version test');
  git('config', 'user.email', 'test@example.invalid');
  mkdirSync('scripts/release', { recursive: true });
  const plan = (base, id) => JSON.stringify({ id, baseRevision: base, services: ['h5'] }, null, 2) + '\n';
  const commit = (msg) => {
    git('add', '.');
    git('commit', '-qm', msg);
    return git('rev-parse', 'HEAD');
  };
  write('scripts/release/plan.json', plan('0'.repeat(40), 'previous'));
  const main = commit('baseline');
  git('branch', 'test');
  git('switch', '-qc', 'spring');
  git('switch', '-qc', 'task-a');
  write('feature', 'one');
  const a = commit('A');
  git('switch', '-q', 'spring');
  git('merge', '--no-ff', '-qm', 'A', 'task-a');
  const mergeA = git('rev-parse', 'HEAD');
  git('switch', '-qc', 'plan-review');
  write('scripts/release/plan.json', plan(main, 'spring'));
  commit('reviewed plan');
  git('switch', '-q', 'spring');
  git('merge', '--no-ff', '-qm', 'release plan PR', 'plan-review');
  const head = git('rev-parse', 'HEAD');
  const repo = { id: 1415659399, full_name: 'kyriswu/huahuo-server' };
  const describe = (name, sha) => ({ ref: name, sha, repo });
  const prs = new Map([
    [
      1,
      {
        number: 1,
        merged: true,
        merge_commit_sha: mergeA,
        head: describe('task-a', a),
        base: describe('spring', main),
      },
    ],
  ]);
  const refs = { main, spring: head, test: main },
    jobs = [],
    posted = [],
    trees = new Map();
  let num = 10;
  let rules = [
    { type: 'non_fast_forward' },
    { type: 'pull_request' },
    {
      type: 'required_status_checks',
      parameters: {
        strict_required_status_checks_policy: true,
        required_status_checks: [{ context: 'Server CI', integration_id: 15368 }],
      },
    },
  ];
  async function read(path) {
    if (path.startsWith('/rules/branches/')) return rules;
    const ref = path.split('/git/ref/heads/')[1];
    if (ref) return { ref: 'refs/heads/' + ref, object: { type: 'commit', sha: refs[ref] } };
    if (path.startsWith('/git/matching-refs/heads/')) return [];
    if (path.startsWith('/commits/')) return [...prs.values()].filter((p) => p.merge_commit_sha === path.split('/')[2]);
    if (/^\/pulls\/\d+$/.test(path)) return prs.get(Number(path.split('/').pop()));
    if (path.startsWith('/pulls?')) {
      const url = new URL('https://fixture.invalid' + path);
      return [...prs.values()].filter(
        (p) => p.base.ref === url.searchParams.get('base') && 'kyriswu:' + p.head.ref === url.searchParams.get('head'),
      );
    }
    throw Error('Unexpected read ' + path);
  }
  async function post(path, body) {
    posted.push([path, body]);
    if (path === '/pulls') {
      const pr = {
        number: ++num,
        state: 'open',
        head: describe(body.head, refs[body.head]),
        base: describe(body.base, refs[body.base]),
      };
      prs.set(pr.number, pr);
      return pr;
    }
    if (path === '/git/trees') {
      git('read-tree', body.base_tree);
      for (const f of body.tree) {
        let hash = f.sha;
        if ('content' in f) {
          write('plan-fixture', f.content);
          hash = git('hash-object', '-w', 'plan-fixture');
        }
        if (hash === null) git('update-index', '--force-remove', f.path);
        else git('update-index', '--add', '--cacheinfo', f.mode, hash, f.path);
      }
      const tree = git('write-tree');
      trees.set(tree, true);
      return { sha: tree };
    }
    if (path === '/git/commits') {
      assert.ok(trees.get(body.tree));
      return {
        sha: git('commit-tree', body.tree, '-p', body.parents[0], '-p', body.parents[1], '-m', 'isolated send'),
      };
    }
    if (path === '/git/refs') {
      const key = body.ref.slice('refs/heads/'.length);
      assert.ok(key.startsWith('send-test/'));
      refs[key] = body.sha;
      return {};
    }
    throw Error('Unexpected write ' + path);
  }
  const draft = {
    id: '4f03fcb7-91a1-4192-a66e-d9f31b9e2453',
    revision: 2,
    state: 'testing',
    kind: 'release',
    ref: 'spring',
    head,
    main,
    prs: [1],
  };
  const current = async () => true;
  const applied = async (_, options) => {
    assert.deepEqual(options, { voiceprint: false });
    return { server: { sha: refs.test, verified: true } };
  };
  const enforced = rules;
  rules = [];
  await assert.rejects(verifySource(read, draft), /VERSION_BRANCH_RULES/);
  rules = enforced;
  const sent = await sendVersion(draft, read, post, current, applied);
  assert.equal(sent.head.ref, 'spring');
  assert.equal(sent.base.ref, 'test');
  function landTest(pr) {
    const t = git(
      'commit-tree',
      git('rev-parse', pr.head.sha + '^{tree}'),
      '-p',
      refs.test,
      '-p',
      pr.head.sha,
      '-m',
      'test PR',
    );
    Object.assign(pr, { merged: true, state: 'closed', merge_commit_sha: t });
    refs.test = t;
    return t;
  }
  const t1 = landTest(sent);
  const writes = posted.length;
  assert.equal((await sendVersion(draft, read, post, current, applied)).number, sent.number);
  assert.equal(posted.length, writes);
  await assert.rejects(verifyTasks(read, { ...draft, kind: 'hotfix', prs: [null] }), /UNASSIGNED_COMMIT/);
  const accepted = (d, n, s) => ({
    ...d,
    state: 'accepted',
    revision: 4,
    testPR: n,
    test: s,
    releaseRun: 21,
    releaseAttempt: 1,
    digest: 'sha256:' + 'a'.repeat(64),
  });
  const proof = async (_, record) => {
    jobs.push(record);
    return { control: main, attempt: 1, digest: 'sha256:' + 'a'.repeat(64) };
  };
  const v = accepted(draft, sent.number, t1);
  const release = await proposeVersion(v, read, post, current, proof);
  assert.equal(release.head.sha, head);
  assert.equal(release.head.ref, 'spring');
  assert.equal(release.base.ref, 'main');
  const count = posted.length;
  assert.equal((await proposeVersion(v, read, post, current, proof)).number, release.number);
  assert.equal(posted.length, count);
  await assert.rejects(verifyTasks(read, { ...v, prs: [null] }), /TASKS_INCOMPLETE/);
  await assert.rejects(verifyTasks(read, { ...v, prs: [1, 1] }), /TASKS_INCOMPLETE/);
  prs.set(9, { ...prs.get(1), number: 9, base: describe('other', main) });
  await assert.rejects(verifyTasks(read, { ...v, prs: [9] }), /TASK_PR/);
  git('read-tree', 'HEAD');
  git('switch', '-qc', 'repair', main);
  write('fix', 'only');
  write('scripts/release/plan.json', plan(main, 'fix'));
  const h = commit('fix');
  refs.repair = h;
  const hot = { ...draft, kind: 'hotfix', ref: 'repair', head: h, prs: [null] };
  const sendHot = await sendVersion(hot, read, post, current, applied);
  assert.equal(sendHot.head.ref, deliveryBranch(hot, t1));
  assert.deepEqual(git('show', '-s', '--format=%P', sendHot.head.sha).split(' '), [t1, h]);
  assert.equal(JSON.parse(git('show', sendHot.head.sha + ':scripts/release/plan.json')).baseRevision, t1);
  const t2 = landTest(sendHot),
    vHot = accepted(hot, sendHot.number, t2);
  const hotPR = await proposeVersion(vHot, read, post, current, proof);
  assert.equal(hotPR.head.ref, 'repair');
  assert.equal(hotPR.head.sha, h);
  assert.deepEqual(git('diff', '--name-only', main, h).split('\n'), ['fix', 'scripts/release/plan.json']);
  assert.ok(git('ls-tree', t2, '--', 'feature'));
  assert.equal(git('ls-tree', h, '--', 'feature'), '');
  const polluted = git('commit-tree', git('rev-parse', t2 + '^{tree}'), '-p', h, '-p', t2, '-m', 'bad update');
  refs.repair = polluted;
  await assert.rejects(verifySource(read, { ...vHot, head: polluted }), /TEST_HISTORY/);
  refs.repair = h;
  await assert.rejects(verifyTestPR(read, { ...vHot, testPR: sent.number }), /TEST_PR/);
  refs.main = h;
  await assert.rejects(verifySource(read, v), /VERSION_MOVED/);
  refs.main = main;
  await assert.rejects(proposeVersion({ ...vHot, releaseAttempt: 2 }, read, post, current, proof), /ACCEPTANCE_MOVED/);
  hotPR.state = 'closed';
  await assert.rejects(existingPR(read, 'repair', 'main', h), /PR_CLOSED/);
  assert.ok(jobs.every((j) => [t1, t2].includes(j.sha)));
});

test('a separate public job must confirm the deployed Server SHA for version delivery', async () => {
  const sha = 'a'.repeat(40);
  const control = 'b'.repeat(40);
  const repo = { id: 1415659399, full_name: 'kyriswu/huahuo-server' };
  const run = {
    id: 44, run_attempt: 1, status: 'completed', repository: repo, head_repository: repo,
    head_branch: 'main', head_sha: control, event: 'workflow_run', path: '.github/workflows/test-server-release.yml',
  };
  const step = (name) => ({ name, conclusion: 'success' });
  const job = {
    id: 52, run_id: run.id, run_attempt: 1, head_branch: 'main', head_sha: control, status: 'completed',
    steps: [
      step('发布候选 · ' + sha), step('发布服务 · server'), step('执行部署并核对测试 K8S 集群回执'),
      step('集群回执 · server · ' + sha + ' · sha256:' + 'c'.repeat(64)), step('集群已更新 · ' + sha),
    ],
  };
  const publicJob = {
    name: '核对已部署版本的公网入口', run_id: run.id, head_sha: control, conclusion: 'success',
    steps: [step('发布成功 · ' + sha)],
  };
  const read = async (path) => {
    if (path.startsWith('/deployments?')) return [{
      id: 70, ref: 'main', environment: 'test', sha: control, performed_via_github_app: { slug: 'github-actions' },
    }];
    if (path.startsWith('/deployments/70/statuses?')) return [{
      state: 'success', log_url: 'https://github.com/' + repo.full_name + '/actions/runs/44/job/52',
    }];
    if (path === '/actions/runs/44') return run;
    if (path === '/actions/jobs/52') return job;
    if (path === '/actions/runs/44/jobs?filter=latest&per_page=100') return { total_count: 1, jobs: [publicJob] };
    throw Error('Unexpected read ' + path);
  };
  const readBaseline = () => readAppliedReleases(read, { voiceprint: false });
  assert.equal((await readBaseline()).server.verified, true);
  publicJob.steps = [step('发布成功 · ' + 'd'.repeat(40))];
  assert.equal((await readBaseline()).server.verified, false);
});
