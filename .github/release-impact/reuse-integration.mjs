import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { ciIntegrationGroups } from '../../scripts/integration-groups.mjs';
import { CI_PATH, REPOSITORY, githubReader, isSha } from '../../scripts/release/release-events.mjs';

const positiveId = value => Number.isSafeInteger(value) && value > 0;
const succeeded = item => item?.status === 'completed' && item.conclusion === 'success';
const integrationPrefix = 'PostgreSQL and Redis integration (';
export const integrationStep = 'PostgreSQL, Redis and Manticore integration tests';

function completeList(response, key) {
  const items = response?.[key];
  return Array.isArray(items) && response.total_count === items.length ? items : null;
}

function passedStep(job, name) {
  const matches = job?.steps?.filter(step => step.name === name);
  return matches?.length === 1 && succeeded(matches[0]);
}

/**
 * Reuse only integration results from the actual merged, same-repository PR.
 * The pushed commit still runs the full code and release-plan checks. A missing
 * or ambiguous GitHub record always means running integration again.
 */
export async function findReusableIntegration({ revision, before, tree, parents }, read) {
  if (![revision, before, tree].every(isSha) || !Array.isArray(parents)
    || parents.length !== 2 || parents[0] !== before || !parents.every(isSha)) return null;
  const head = parents[1];
  try {
    const pulls = await read('/commits/' + revision + '/pulls?per_page=100');
    if (!Array.isArray(pulls) || pulls.length >= 100) return null;
    const merged = pulls.filter(pr => positiveId(pr.number) && pr.merge_commit_sha === revision
      && pr.base?.ref === 'test' && pr.merged_at);
    if (merged.length !== 1) return null;
    const pr = await read('/pulls/' + merged[0].number);
    const repoId = pr.base?.repo?.id;
    const mergedAt = Date.parse(pr.merged_at);
    if (pr.number !== merged[0].number || pr.merged !== true || pr.merge_commit_sha !== revision
      || pr.base.ref !== 'test' || pr.base.sha !== before || pr.head?.sha !== head
      || pr.base.repo?.full_name !== REPOSITORY || pr.head.repo?.full_name !== REPOSITORY
      || !positiveId(repoId) || pr.head.repo.id !== repoId || !Number.isFinite(mergedAt)) return null;

    const runs = completeList(await read('/actions/workflows/release-smoke-check.yml/runs?event=pull_request&head_sha=' + head + '&per_page=100'), 'workflow_runs');
    if (!runs?.length || runs.some(run => !positiveId(run.id))) return null;
    const run = runs.filter(item => item.head_branch === pr.head.ref).sort((a, b) => b.id - a.id)[0];
    if (!succeeded(run) || run.path !== CI_PATH || run.event !== 'pull_request' || run.head_sha !== head
      || run.repository?.id !== repoId || run.head_repository?.id !== repoId || !positiveId(run.run_attempt)) return null;

    const jobs = completeList(await read('/actions/runs/' + run.id + '/attempts/' + run.run_attempt + '/jobs?per_page=100'), 'jobs');
    if (!jobs?.length) return null;
    const passedJob = name => {
      const matches = jobs.filter(job => job.name === name);
      const job = matches[0];
      if (matches.length === 1 && succeeded(job) && job.run_id === run.id && job.run_attempt === run.run_attempt
        && job.head_sha === head && Date.parse(job.completed_at) <= mergedAt) return job;
    };
    const prRecord = ['PR 检查记录', pr.number, 'test', pr.head.ref, head, repoId].join(' · ');
    if (!passedJob('Select and verify CI scope') || !passedJob('Server CI')
      || !passedStep(passedJob('Server code checks'), prRecord)) return null;

    const names = ciIntegrationGroups.map(group => integrationPrefix + group + ')');
    if (jobs.filter(job => job.name.startsWith(integrationPrefix)).length !== names.length) return null;
    const proof = ['Integration checkout', before, tree].join(' · ');
    for (const name of names) {
      const job = passedJob(name);
      if (!passedStep(job, proof) || !passedStep(job, integrationStep)) return null;
    }
    return { runId: run.id, prNumber: pr.number };
  } catch {
    // Unavailable, truncated or changed API metadata must not shorten CI.
    return null;
  }
}

async function main(env = process.env) {
  if (env.GITHUB_EVENT_NAME !== 'push' || env.GITHUB_REF !== 'refs/heads/test'
    || env.GITHUB_REPOSITORY !== REPOSITORY) return;
  let result = null;
  try {
    const git = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000 }).trim();
    const revision = git('rev-parse', 'HEAD');
    if (revision === env.GITHUB_SHA) {
      result = await findReusableIntegration({
        revision, before: env.BASE_SHA, tree: git('rev-parse', 'HEAD^{tree}'),
        parents: git('show', '-s', '--format=%P', 'HEAD').split(' '),
      }, githubReader(env.GH_TOKEN));
    }
  } catch { /* Run full integration if Git or GitHub is unavailable. */ }
  if (result) {
    appendFileSync(env.GITHUB_OUTPUT, 'run_id=' + result.runId + '\n');
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY,
      'Integration: verified the exact merged tree against all PR integration jobs (PR #' + result.prNumber
      + ', [run ' + result.runId + '](https://github.com/' + REPOSITORY + '/actions/runs/' + result.runId + ')).\n');
    console.log('Verified reusable PR integration run ' + result.runId + '.');
  } else {
    console.log('No matching completed PR integration evidence. Run full integration.');
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
