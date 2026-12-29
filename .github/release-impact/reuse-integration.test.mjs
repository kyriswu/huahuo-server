import test from 'node:test';
import assert from 'node:assert/strict';
import { ciIntegrationGroups } from '../../scripts/integration-groups.mjs';
import { readFileSync } from 'node:fs';
import { findReusableIntegration, integrationStep } from './reuse-integration.mjs';

const before = '1'.repeat(40), head = '2'.repeat(40), revision = '3'.repeat(40), tree = '4'.repeat(40);
const repo = { full_name: 'kyriswu/huahuo-server', id: 1415659399 };
const prNumber = 10, runId = 1234;
const snapshot = { before, revision, tree, parents: [before, head] };
const step = name => ({ name, status: 'completed', conclusion: 'success' });

function fixture() {
  const pr = { number: prNumber, merged: true, merged_at: '2026-12-20T00:05:00Z', merge_commit_sha: revision,
    base: { ref: 'test', sha: before, repo: { ...repo } }, head: { ref: 'codex/fixture', sha: head, repo: { ...repo } } };
  const run = { id: runId, status: 'completed', conclusion: 'success', path: '.github/workflows/release-smoke-check.yml',
    event: 'pull_request', head_sha: head, head_branch: pr.head.ref, repository: { ...repo }, head_repository: { ...repo }, run_attempt: 1 };
  const job = (name, steps = []) => ({ name, status: 'completed', conclusion: 'success', head_sha: head, run_id: runId,
    run_attempt: 1, completed_at: '2026-12-20T00:04:00Z', steps: steps.map(step) });
  const jobs = [
    job('Select and verify CI scope'),
    job('Server code checks', [['PR 检查记录', prNumber, 'test', pr.head.ref, head, repo.id].join(' · ')]),
    ...ciIntegrationGroups.map(group => job('PostgreSQL and Redis integration (' + group + ')',
      [['Integration checkout', before, tree].join(' · '), integrationStep])),
    job('Server CI'),
  ];
  const runs = [run];
  const read = async path => {
    if (path === '/commits/' + revision + '/pulls?per_page=100') return [{ number: prNumber, merged_at: pr.merged_at,
      merge_commit_sha: revision, base: { ref: 'test' } }];
    if (path === '/pulls/' + prNumber) return pr;
    if (path === '/actions/workflows/release-smoke-check.yml/runs?event=pull_request&head_sha=' + head + '&per_page=100') {
      return { total_count: runs.length, workflow_runs: runs };
    }
    if (path === '/actions/runs/' + runId + '/attempts/1/jobs?per_page=100') return { total_count: jobs.length, jobs };
    throw Error('unexpected fixture request');
  };
  return { pr, run, runs, jobs, read };
}

test('the workflow names the integration step checked by the reuse verifier', () => {
  const workflow = readFileSync(new URL('../workflows/release-smoke-check.yml', import.meta.url), 'utf8');
  const steps = workflow.split('\n').filter(line => line.trim() === '- name: ' + integrationStep);
  assert.equal(steps.length, 1);
});

test('reuses the actual merged tree only after every PR integration job passed', async () => {
  const f = fixture();
  assert.deepEqual(await findReusableIntegration(snapshot, f.read), { runId, prNumber });
});

test('requires a two-parent merge whose first parent is the push base', async () => {
  const read = () => assert.fail('invalid local merge must not query GitHub');
  for (const input of [{ ...snapshot, before: head }, { ...snapshot, parents: [before] }, { ...snapshot, tree: 'unknown' }]) {
    assert.equal(await findReusableIntegration(input, read), null);
  }
});

test('requires the actual merged PR, same repository and its exact commits', async () => {
  for (const change of [
    f => { f.pr.merged = false; },
    f => { f.pr.merge_commit_sha = head; },
    f => { f.pr.base.sha = head; },
    f => { f.pr.head.sha = before; },
    f => { f.pr.head.repo.id = 1; },
  ]) {
    const f = fixture(); change(f);
    assert.equal(await findReusableIntegration(snapshot, f.read), null);
  }
});

test('requires the latest successful PR run and its own completed attempt', async () => {
  for (const change of [
    f => { f.run.conclusion = 'failure'; },
    f => { f.run.event = 'workflow_dispatch'; },
    f => { f.run.head_sha = before; },
    f => { f.run.head_repository.id = 1; },
    f => { f.runs.push({ ...f.run, id: runId + 1, status: 'in_progress' }); },
    f => { f.jobs[2].run_attempt = 2; },
    f => { f.jobs[2].completed_at = '2026-12-20T00:06:00Z'; },
  ]) {
    const f = fixture(); change(f);
    assert.equal(await findReusableIntegration(snapshot, f.read), null);
  }
});

test('missing, skipped, failed or mismatched checkout/integration steps force a fresh run', async () => {
  for (const change of [
    f => { f.jobs[1].steps[0].name = 'PR 检查记录 · other'; },
    f => { f.jobs[2].steps[0].name = ['Integration checkout', before, head].join(' · '); },
    f => { f.jobs[2].steps[0].name = ['Integration checkout', head, tree].join(' · '); },
    f => { f.jobs[2].steps[1].name = 'PostgreSQL and Redis integration tests'; },
    f => { f.jobs[2].steps[1].conclusion = 'skipped'; },
    f => { f.jobs[2].conclusion = 'failure'; },
    f => { f.jobs.splice(3, 1); },
    f => { f.jobs.push({ ...f.jobs[2] }); },
    f => { f.jobs.at(-1).conclusion = 'failure'; },
  ]) {
    const f = fixture(); change(f);
    assert.equal(await findReusableIntegration(snapshot, f.read), null);
  }
});

test('API errors, incomplete listings and ambiguous merged PRs cannot shorten CI', async () => {
  const { read } = fixture();
  assert.equal(await findReusableIntegration(snapshot, async () => { throw Error('unavailable'); }), null);
  assert.equal(await findReusableIntegration(snapshot, async path => {
    const result = await read(path);
    if (path.includes('/jobs?')) return { ...result, total_count: result.total_count + 1 };
    return result;
  }), null);
  assert.equal(await findReusableIntegration(snapshot, async path => {
    const result = await read(path);
    if (path.startsWith('/commits/')) return [...result, { ...result[0], number: prNumber + 1 }];
    return result;
  }), null);
});
