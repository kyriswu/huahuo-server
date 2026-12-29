import { appendFile, readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { REPOSITORY, isSha, githubReader, readReleaseEventContext, verifyCiTrigger } from './release-events.mjs';
const failed = () => { throw Error('MAIN_RELEASE_PREPARATION_FAILED'); };
// Only the reviewed merge itself can request production. PR text and branch names are untrusted.
export async function requestedByOwner(sha, read) {
  const commit = await read('/git/commits/' + sha);
  const intent = /^Huahuo Harness · 合并并发布 #([1-9]\d*)\n\nmain ([a-f0-9]{40})\nhead ([a-f0-9]{40})$/.exec(
    commit.message?.trimEnd() ?? '');
  if (!intent || commit.sha !== sha || commit.parents?.length !== 2
    || commit.parents[0].sha !== intent[2] || commit.parents[1].sha !== intent[3]) return false;
  const pr = await read('/pulls/' + intent[1]);
  return pr.number === Number(intent[1]) && pr.merged === true && pr.merge_commit_sha === sha
    && pr.merged_by?.id === 5120703 && pr.base?.ref === 'main' && pr.base.repo?.full_name === REPOSITORY
    && pr.base.sha === intent[2] && pr.head?.sha === intent[3] && pr.head.repo?.full_name === REPOSITORY;
}

export async function prepareMainRelease(context, plan, read) {
  if (context.eventName !== 'workflow_run' || context.repository !== REPOSITORY
    || context.ref !== 'refs/heads/main' || !isSha(context.controlSha)) failed();
  const trigger = verifyCiTrigger(context, 'main');
  if (trigger.head_sha !== context.controlSha) return { status: 'skipped', reason: 'main-moved' };
  const run = await read(`/actions/runs/${trigger.id}`);
  verifyCiTrigger({ ...context, trigger: run }, 'main');
  if (run.id !== trigger.id || run.head_sha !== context.controlSha) failed();
  const ref = await read('/git/ref/heads/main');
  if (ref.ref !== 'refs/heads/main' || ref.object?.type !== 'commit') failed();
  if (ref.object.sha !== context.controlSha) return { status: 'skipped', reason: 'main-moved' };
  if (plan?.version !== 1 || !/^[a-z0-9][a-z0-9-]{2,63}$/.test(plan.id) || !isSha(plan.baseRevision)
    || !Array.isArray(plan.services) || plan.services.some(role => !['api-server', 'admin', 'worker', 'scheduler', 'h5', 'web'].includes(role))
    || !Array.isArray(plan.database?.migrations) || plan.database.migrations.some(file => !/^[0-9]{4}_[a-z0-9_]+\.sql$/.test(file))
    || !Array.isArray(plan.configuration?.changes) || plan.configuration.changes.some(change => !/^[A-Z][A-Z0-9_]{0,127}$/.test(change.key))) failed();
  return { status: 'prepared', sha: context.controlSha, planId: plan.id, services: plan.services,
    migrationCount: plan.database.migrations.length, configurationKeys: plan.configuration.changes.map(change => change.key),
    productionConnected: false, productionBaseline: null, productionDeployment: 'not-executed' };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const context = await readReleaseEventContext();
    const plan = JSON.parse(await readFile('scripts/release/plan.json', 'utf8'));
    const read = githubReader(process.env.GH_TOKEN);
    const result = await prepareMainRelease(context, plan, read);
    const publish = result.status === 'prepared' && await requestedByOwner(result.sha, read);
    console.log(JSON.stringify(result));
    if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT,
      `candidate=${result.status === 'prepared' ? result.sha : ''}\npublish=${publish}\n`);
    if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY,
      result.status === 'prepared' ? `Main candidate prepared: ${result.sha}\n\nPlan: ${result.planId}; migrations: ${result.migrationCount}.\n\n`
        + (publish ? 'Owner requested publication. Production approval is required.\n' : 'Summary only. No deployment requested.\n')
        : 'Stale main CI skipped; no production operation executed.\n');
  } catch { console.error('::error::MAIN_RELEASE_PREPARATION_FAILED'); process.exitCode = 1; }
}
