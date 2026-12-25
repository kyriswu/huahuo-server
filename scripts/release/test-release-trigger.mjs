import { execFileSync } from 'node:child_process';
import { appendFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import maintenancePlans from '../../deploy/k8s/test-maintenance-plans.json' with { type: 'json' };
import { resolveTestReleaseRevision } from './test-release-source.mjs';
import { githubReader, isSha, readReleaseEventContext, REPOSITORY, verifyCiTrigger } from './release-events.mjs';
const fail = code => { throw Error(code); };
const RUN_ID = /^[1-9][0-9]{0,15}$/;
export function maintenanceRequest(env, context) {
  if (!env.REQUESTED_OPERATION || env.REQUESTED_OPERATION === 'recover') return;
  if (env.REQUESTED_OPERATION !== 'maintenance' || context.eventName !== 'workflow_dispatch'
    || context.repository !== REPOSITORY || context.ref !== 'refs/heads/main'
    || env.GITHUB_ACTOR_ID !== '5120703' || env.GITHUB_ACTOR !== 'kyriswu' || env.REQUEST_TRIGGERING_ACTOR !== 'kyriswu'
    || env.GITHUB_RUN_ATTEMPT !== '1' || !RUN_ID.test(env.GITHUB_RUN_ID ?? '')
    || !isSha(env.REQUESTED_TEST_SHA)) fail('TEST_RELEASE_MAINTENANCE_NOT_AUTHORIZED');
  return { run: env.GITHUB_RUN_ID, sha: env.REQUESTED_TEST_SHA };
}
export async function requestedReleaseContext(env) {
  const context = await readReleaseEventContext(env);
  const maintenance = maintenanceRequest(env, context);
  if (maintenance) {
    return { ...context, expectedTargetSha: maintenance.sha, maintenanceRun: maintenance.run };
  }
  if (context.eventName === 'workflow_dispatch' && env.REQUESTED_TEST_SHA) {
    if (!isSha(env.REQUESTED_TEST_SHA)) fail('TEST_RELEASE_SOURCE_NOT_VERIFIED');
    return { ...context, expectedTargetSha: env.REQUESTED_TEST_SHA };
  }
  return context;
}
const controlFiles = new Set([
  '.github/workflows/test-server-release.yml', '.github/workflows/main-release-readiness.yml',
  '.github/workflows/release-smoke-check.yml', '.github/pull_request_template.md',
  'scripts/release/release-events.mjs', 'scripts/release/test-release-source.mjs',
  'scripts/release/test-release-trigger.mjs', 'scripts/release/main-release-readiness.mjs',
  'scripts/release/deployment-policy.py',
  'src/release/plan.ts',
  'scripts/release/test-publish.mjs',
  'scripts/integration.mjs', 'scripts/integration-groups.mjs',
  '.codex/config.toml', 'scripts/codegraph-worktree.sh',
]);
const noApplicationChange = path => controlFiles.has(path) || path.startsWith('docs/') || path.startsWith('.agents/skills/')
  || path.startsWith('deploy/k8s/')
  || path.startsWith('.github/release-impact/') || /^tests\/(?:unit|contract|integration)\/.+\.test\.ts$/.test(path)
  || /^h5-ui\/tests\/[^/]+\.test\.mjs$/.test(path)
  || ['.github/CODEOWNERS', '.gitignore', 'AGENTS.md'].includes(path);
const voiceprintWorkflow = '.github/workflows/voiceprint-ci.yml';
const titleOnlyWorkflows = new Set([
  '.github/workflows/release-smoke-check.yml', '.github/workflows/release-smoke.yml', voiceprintWorkflow,
]);

function isWorkflowNamingChange(file) {
  if (file.status !== 'modified' || file.previous_filename !== undefined) return false;
  // This control workflow also changes its subscription to the renamed CI.
  if (file.filename === '.github/workflows/main-release-readiness.yml') return true;
  if (!titleOnlyWorkflows.has(file.filename) || file.additions !== 1 || file.deletions !== 1
    || typeof file.patch !== 'string') return false;
  const changes = file.patch.split('\n').filter(line => /^[+-]/.test(line));
  return changes.length === 2 && /^-name: +\S/.test(changes[0]) && /^\+name: +\S/.test(changes[1]);
}
const scopeScript = fileURLToPath(new URL('../../deploy/k8s/test-release-scope.py', import.meta.url));
const retiredAudioWorkflow = '.github/workflows/audio-extractor-ci.yml';
const retiredAudioSource = path => path.startsWith('services/audio-extractor/');
const retiredAudioPath = path => path === retiredAudioWorkflow || retiredAudioSource(path);

// A later docs-only PR can sit on top of application changes that never updated the plan.
export function verifyRecoveryRange(target, cwd = process.cwd()) {
  if (!isSha(target)) fail('TEST_RELEASE_SOURCE_NOT_VERIFIED');
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trimEnd();
  let changed;
  try {
    if (git('rev-parse', '--is-shallow-repository') !== 'false') fail('TEST_RELEASE_RECOVERY_HISTORY_UNVERIFIED');
    const reviewed = git('log', '--first-parent', '-1', '--format=%H', target, '--', 'scripts/release/plan.json');
    if (!isSha(reviewed)) fail('TEST_RELEASE_RECOVERY_HISTORY_UNVERIFIED');
    changed = git('diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-only', '-z', reviewed, target, '--');
  } catch { fail('TEST_RELEASE_RECOVERY_HISTORY_UNVERIFIED'); }
  if (changed.split('\0').some(path => path && !noApplicationChange(path))) fail('TEST_RELEASE_PLAN_UPDATE_REQUIRED');
}

/** Read merged-PR changes, including rename sources; never run test code/artifacts. */
export async function testReleaseIntent(context, read) {
  const target = context.expectedTargetSha;
  if (!isSha(target) || (context.eventName !== 'workflow_dispatch' && target !== verifyCiTrigger(context, 'test').head_sha)) {
    fail('TEST_RELEASE_SOURCE_NOT_VERIFIED');
  }
  const pulls = await read(`/commits/${target}/pulls?per_page=100`);
  if (!Array.isArray(pulls)) fail('TEST_RELEASE_MERGED_PR_REQUIRED');
  const matches = pulls.filter(pr => Number.isSafeInteger(pr.number) && pr.number > 0
    && pr.base?.ref === 'test' && pr.merge_commit_sha === target && pr.merged_at);
  if (matches.length !== 1) fail('TEST_RELEASE_MERGED_PR_REQUIRED');
  const pr = await read(`/pulls/${matches[0].number}`);
  if (!pr.merged || pr.merge_commit_sha !== target || pr.base?.ref !== 'test' || pr.base.repo?.full_name !== REPOSITORY
    || pr.head?.repo?.full_name !== REPOSITORY || !Number.isSafeInteger(pr.changed_files) || pr.changed_files < 0) fail('TEST_RELEASE_MERGED_PR_REQUIRED');
  const files = [];
  for (let page = 1; page <= 30; page++) {
    const batch = await read(`/pulls/${pr.number}/files?per_page=100&page=${page}`);
    if (!Array.isArray(batch)) fail('TEST_RELEASE_FILE_LIST_INCOMPLETE');
    files.push(...batch);
    if (batch.length < 100) break;
  }
  if (files.length !== pr.changed_files || files.some(file => typeof file.filename !== 'string'
    || (file.status === 'renamed' && !file.previous_filename)
    || (file.previous_filename !== undefined && typeof file.previous_filename !== 'string'))) fail('TEST_RELEASE_FILE_LIST_INCOMPLETE');
  if (files.length === 0) {
    const commit = await read(`/git/commits/${target}`);
    const parentSha = commit?.parents?.[0]?.sha;
    if (commit?.sha !== target || !isSha(parentSha) || !isSha(commit.tree?.sha)) fail('TEST_RELEASE_FILE_LIST_INCOMPLETE');
    const parent = await read(`/git/commits/${parentSha}`);
    if (parent?.sha !== parentSha || parent.tree?.sha !== commit.tree.sha) fail('TEST_RELEASE_FILE_LIST_INCOMPLETE');
    return { deploy: false, reason: 'no-application-change' };
  }
  const paths = files.flatMap(file => [file.filename, ...(file.previous_filename ? [file.previous_filename] : [])]);
  // The retired service is absent from the Server image. Its deletion must not start a rollout.
  if (paths.some(retiredAudioPath)) {
    const removedTogether = paths.includes(retiredAudioWorkflow) && paths.some(retiredAudioSource);
    const deletionOnly = files.every(({ filename, previous_filename, status }) => previous_filename === undefined
      && (retiredAudioPath(filename) ? status === 'removed' : filename === 'README.md' && status === 'modified'));
    if (!removedTogether || !deletionOnly) fail('TEST_RELEASE_RETIRED_AUDIO_CHANGE');
    return { deploy: false, reason: 'retired-audio-removal' };
  }
  if (paths.includes('scripts/release/plan.json')) return { deploy: true, reason: 'reviewed-release-plan' };
  if (files.every(isWorkflowNamingChange)) return { deploy: false, reason: 'no-application-change' };
  const scope = execFileSync('python3', ['-I', scopeScript], {
    input: JSON.stringify(files.map(file => [file.filename, file.previous_filename ?? file.filename])), encoding: 'utf8',
  }).trim();
  if (scope === 'voiceprint') return { lane: 'voiceprint', deploy: true, reason: 'independent-voiceprint-service' };
  if (scope !== 'server' || !paths.every(noApplicationChange)) fail('TEST_RELEASE_PLAN_UPDATE_REQUIRED');
  if (context.eventName === 'workflow_dispatch') return { deploy: true, reason: 'explicit-dispatch' };
  return { deploy: false, reason: 'no-application-change' };
}

export async function verifyVoiceprintCi(target, read, wait = delay) {
  if (!isSha(target)) fail('TEST_RELEASE_VOICEPRINT_CI_INVALID');
  for (let attempt = 0; attempt < 60; attempt++) {
    if (attempt) await wait(10_000);
    const response = await read(`/actions/runs?branch=test&event=push&head_sha=${target}&per_page=100`);
    const runs = response?.workflow_runs;
    if (!Array.isArray(runs) || response.total_count !== runs.length) fail('TEST_RELEASE_VOICEPRINT_CI_INVALID');
    const latest = runs.filter(run => run?.path === voiceprintWorkflow && run.event === 'push' && run.head_branch === 'test'
      && run.head_sha === target && run.head_repository?.full_name === REPOSITORY && Number.isSafeInteger(run.id) && run.id > 0)
      .sort((a, b) => b.id - a.id)[0];
    if (latest?.status !== 'completed') continue;
    if (latest.conclusion !== 'success') fail('TEST_RELEASE_VOICEPRINT_CI_FAILED');
    return;
  }
  fail('TEST_RELEASE_VOICEPRINT_CI_PENDING');
}
export async function resolveTestReleaseTrigger(context, token, fetchImpl = fetch) {
  const revision = await resolveTestReleaseRevision(context, token, fetchImpl);
  const read = githubReader(token, fetchImpl);
  const intent = await testReleaseIntent({ ...context, expectedTargetSha: revision.targetSha }, read);
  if (context.maintenanceRun && (!intent.deploy || intent.lane === 'voiceprint')) fail('TEST_RELEASE_MAINTENANCE_PLAN_REQUIRED');
  if (!intent.deploy) return { ...revision, ...intent };
  if (intent.reason === 'explicit-dispatch') verifyRecoveryRange(revision.targetSha);
  if (intent.lane === 'voiceprint') {
    await verifyVoiceprintCi(revision.targetSha, read);
    return { ...revision, ...intent };
  }
  const readiness = await readTestReleaseReadiness(revision.targetSha, read);
  if (context.maintenanceRun) {
    if (!readiness.maintenanceTarget) fail('TEST_RELEASE_MAINTENANCE_PLAN_REQUIRED');
    return { ...revision, ...intent, ...readiness, deploy: true, maintenanceRun: context.maintenanceRun };
  }
  return { ...revision, ...intent, ...readiness,
    ...(!readiness.automaticReleaseReady ? { deploy: false, reason: readiness.mode === 'maintenance' && !readiness.pendingPrerequisites
      ? 'maintenance-approval-required' : 'release-prerequisites-required' } : {}) };
}

/** Read JSON at the exact tested commit; never execute candidate files on the trusted runner. */
export async function readTestReleaseReadiness(target, read) {
  if (!isSha(target)) fail('TEST_RELEASE_PLAN_NOT_VERIFIED');
  const path = 'scripts/release/plan.json';
  const response = await read(`/contents/${path}?ref=${target}`);
  if (response?.type !== 'file' || response.path !== path || response.encoding !== 'base64'
    || !Number.isSafeInteger(response.size) || response.size < 1 || response.size > 65536
    || typeof response.content !== 'string' || response.content.length > 90000) fail('TEST_RELEASE_PLAN_NOT_VERIFIED');
  const encoded = response.content.replace(/\n/g, '');
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.length !== response.size || bytes.toString('base64') !== encoded) fail('TEST_RELEASE_PLAN_NOT_VERIFIED');
  let plan;
  try { plan = JSON.parse(bytes.toString('utf8')); } catch { fail('TEST_RELEASE_PLAN_NOT_VERIFIED'); }
  const keys = ['database', 'api', 'tasks', 'configuration'];
  if (plan?.version !== 1 || !/^[a-z0-9][a-z0-9-]{2,63}$/.test(plan.id ?? '') || !isSha(plan.baseRevision)
    || !plan.compatibility || typeof plan.compatibility !== 'object' || Array.isArray(plan.compatibility)
    || Object.keys(plan.compatibility).length !== keys.length
    || keys.some(key => typeof plan.compatibility[key] !== 'boolean')) fail('TEST_RELEASE_PLAN_NOT_VERIFIED');
  const rollout = plan.rollout;
  if (Object.hasOwn(plan, 'rollout')) {
    if (!rollout || typeof rollout !== 'object' || Array.isArray(rollout)
      || !['automatic', 'staged', 'maintenance'].includes(rollout.mode)
      || ![rollout.impact, rollout.steps, rollout.recovery].every(value => typeof value === 'string' && value.trim() && value.length <= 2000)
      || (Object.hasOwn(rollout, 'pendingPrerequisites') && (!Array.isArray(rollout.pendingPrerequisites)
        || rollout.pendingPrerequisites.length > 12
        || rollout.pendingPrerequisites.some(value => typeof value !== 'string' || !value.trim() || value.length > 500)))) {
      fail('TEST_RELEASE_PLAN_NOT_VERIFIED');
    }
  }
  const incompatible = keys.filter(key => plan.compatibility[key] === false);
  const mode = rollout?.mode ?? 'legacy';
  const pendingPrerequisites = rollout?.pendingPrerequisites?.length ?? 0;
  const approved = Object.hasOwn(maintenancePlans, plan.id) ? maintenancePlans[plan.id] : undefined;
  const databaseRoles = ['worker', 'scheduler', 'api-server', 'admin'];
  const exactMaintenance = approved && mode === 'maintenance' && !pendingPrerequisites
    && plan.compatibility.database === (approved.databaseCompatible ?? false) && plan.compatibility.api === approved.apiCompatible
    && plan.compatibility.tasks === (approved.tasksCompatible ?? true)
    && plan.compatibility.configuration === (approved.configurationCompatible ?? true)
    && Array.isArray(plan.services) && plan.services.length === databaseRoles.length
    && databaseRoles.every(role => plan.services.includes(role))
    && Array.isArray(plan.database?.migrations) && plan.database.migrations.length === approved.migrations.length
    && approved.migrations.every((name, index) => plan.database.migrations[index] === name)
    && plan.database.preflightSql === `scripts/release/changes/${plan.id}/preflight-db.sql`;
  return { id: plan.id, mode, incompatible, pendingPrerequisites,
    ...(exactMaintenance && { maintenanceTarget: Number(approved.migrations.at(-1).slice(0, 4)) }),
    automaticReleaseReady: mode !== 'maintenance' && !incompatible.length && !pendingPrerequisites };
}

export function formatTestReleaseSummary(result) {
  const header = `## 发布到测试环境\n\n候选提交 \`${result.targetSha}\`\n\n`
    + (typeof result.automaticReleaseReady === 'boolean'
      ? `[本期发布清单](https://github.com/${REPOSITORY}/blob/${result.targetSha}/scripts/release/plan.json)\n\n` : '');
  if (result.deploy) return header + (result.lane === 'voiceprint'
    ? '声纹候选和 CI 已核对，进入独立发布。\n'
    : result.maintenanceRun ? '负责人、候选和 CI 已核对，进入测试 K8s 集群维护预检。\n'
      : '候选和 CI 已核对，进入测试 K8s 集群部署。部署结果见后续任务。\n');
  if (result.automaticReleaseReady !== false) return header + '**无需部署。** 本次没有应用发布操作。\n';
  const names = { database: '数据库', api: 'API', tasks: '任务', configuration: '配置' };
  const incompatible = result.incompatible.map(key => names[key]).join('、');
  const status = result.reason === 'maintenance-approval-required' ? '等待维护窗口' : '等待前置条件';
  return header + `**${status}。** 本次未写库、未更新容器。\n`
    + (incompatible ? `\n兼容性待处理项 ${incompatible}。\n` : '')
    + (result.pendingPrerequisites ? `\n发布清单还有 ${result.pendingPrerequisites} 项前置条件待完成。\n` : '')
    + (result.reason === 'maintenance-approval-required'
      ? '\n由测试环境负责人核对该提交、维护窗口与 PR 中的执行和恢复步骤。\n'
      : '\n由候选负责人补齐前置条件或提供经过验证的切换方案。\n');
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const context = await requestedReleaseContext(process.env);
    const result = await resolveTestReleaseTrigger(context, process.env.GH_TOKEN);
    if (!process.env.GITHUB_ENV || !process.env.GITHUB_OUTPUT) fail('TEST_RELEASE_OUTPUT_REQUIRED');
    await appendFile(process.env.GITHUB_ENV, `TEST_RELEASE_SHA=${result.targetSha}\n`);
    await appendFile(process.env.GITHUB_OUTPUT, `deploy=${result.deploy}\ntarget_sha=${result.targetSha}\nlane=${result.lane ?? 'server'}\nmaintenance_run=${result.maintenanceRun ?? ''}\nmaintenance_target=${result.maintenanceRun ? result.maintenanceTarget : ''}\nreason=${result.reason ?? ''}\n`);
    console.log(JSON.stringify({ status: result.deploy ? 'candidate-verified' : 'skipped', ...result }));
    if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, formatTestReleaseSummary(result));
    if (context.eventName === 'workflow_dispatch' && !result.deploy && result.automaticReleaseReady === false) fail('TEST_RELEASE_PREREQUISITES_REQUIRED');
  } catch (error) {
    console.error(JSON.stringify({ status: 'failed', code: /^TEST_RELEASE_[A-Z_]+$/.test(error?.message) ? error.message : 'TEST_RELEASE_TRIGGER_FAILED' }));
    process.exitCode = 1;
  }
}
