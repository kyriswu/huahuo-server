import { execFileSync } from 'node:child_process';
import { appendFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import maintenancePlans from '../../deploy/k8s/test-maintenance-plans.json' with { type: 'json' };
import { resolveTestReleaseRevision } from './test-release-source.mjs';
import { inspectedRunIds, readAppliedReleases } from './test-release-history.mjs';
import { githubReader, isSha, readReleaseEventContext, REPOSITORY, verifyCiTrigger } from './release-events.mjs';
const fail = (code, detail) => { throw Object.assign(Error(code), { detail }); };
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
  const inspected = inspectedRunIds(env.INSPECTED_RUN);
  if (inspected.length && (context.eventName !== 'workflow_dispatch' || !['recover', 'maintenance'].includes(env.REQUESTED_OPERATION)
    || !isSha(env.REQUESTED_TEST_SHA) || (env.REQUESTED_OPERATION === 'maintenance' && inspected.length !== 1))) fail('TEST_RELEASE_REMOTE_RESULT_PENDING');
  const maintenance = maintenanceRequest(env, context);
  if (maintenance) {
    return { ...context, expectedTargetSha: maintenance.sha, maintenanceRun: maintenance.run,
      ...(env.INSPECTED_RUN && { inspectedRun: env.INSPECTED_RUN }) };
  }
  if (context.eventName === 'workflow_dispatch' && env.REQUESTED_TEST_SHA) {
    if (!isSha(env.REQUESTED_TEST_SHA)) fail('TEST_RELEASE_SOURCE_NOT_VERIFIED');
    return { ...context, expectedTargetSha: env.REQUESTED_TEST_SHA, ...(env.INSPECTED_RUN && { inspectedRun: env.INSPECTED_RUN }) };
  }
  return context;
}
const controlFiles = new Set([
  '.github/workflows/test-server-release.yml', '.github/workflows/main-release-readiness.yml',
  '.github/workflows/release-smoke-check.yml', '.github/pull_request_template.md',
  'scripts/release/release-events.mjs', 'scripts/release/test-release-source.mjs',
  '.github/workflows/promote-test.yml', 'scripts/release/promote-test.mjs',
  'scripts/release/test-release-trigger.mjs', 'scripts/release/test-release-history.mjs', 'scripts/release/main-release-readiness.mjs',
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
  const git = (...args) => historyGit(cwd, ...args);
  if (git('rev-parse', '--is-shallow-repository').trim() !== 'false') fail('TEST_RELEASE_RECOVERY_HISTORY_UNVERIFIED');
  const reviewed = git('log', '--first-parent', '-1', '--format=%H', target, '--', planPath).trim();
  if (runtimeSinceReview(git, reviewed, target).length) fail('TEST_RELEASE_PLAN_UPDATE_REQUIRED');
}

/** Read merged-PR changes, including rename sources; never run test code/artifacts. */
export async function testReleaseIntent(context, read) {
  const target = context.expectedTargetSha;
  if (!isSha(target) || (context.eventName !== 'workflow_dispatch' && target !== verifyCiTrigger(context, 'test').head_sha)) {
    fail('TEST_RELEASE_SOURCE_NOT_VERIFIED');
  }
  return mergedIntent(target, read, context.eventName === 'workflow_dispatch');
}

async function mergedIntent(target, read, recovery = false) {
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
  if (recovery) return { deploy: true, reason: 'explicit-dispatch' };
  return { deploy: false, reason: 'no-application-change' };
}

const planPath = 'scripts/release/plan.json';
const voicePaths = ['services/voiceprint/', 'deploy/k8s/voiceprint/', '.github/workflows/voiceprint-ci.yml'];
const voicePath = path => voicePaths.some(prefix => prefix.endsWith('/') ? path.startsWith(prefix) : path === prefix);

function historyGit(cwd, ...args) {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'] });
  } catch { fail('TEST_RELEASE_RECOVERY_HISTORY_UNVERIFIED'); }
}

// A real deployment base must lie on test's first-parent history. Checking the
// tree diff also accounts for removals, both sides of renames, and later reverts.
function changedSince(git, base, target, paths = []) {
  if (!isSha(base) || !isSha(target)) fail('TEST_RELEASE_RECOVERY_HISTORY_UNVERIFIED');
  const depth = git('rev-list', '--first-parent', '--count', base + '..' + target).trim();
  if (!/^\d+$/.test(depth) || git('rev-parse', target + '~' + depth).trim() !== base) fail('TEST_RELEASE_RECOVERY_HISTORY_UNVERIFIED');
  return git('diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-only', '-z', base, target, '--', ...paths)
    .split('\0').filter(Boolean);
}

function runtimeSinceReview(git, reviewed, target) {
  return changedSince(git, reviewed, target).filter(path => !noApplicationChange(path));
}

// Only these unusual changes can touch a non-application path outside the normal allowlist.
// Validate each original merged PR, including deletions and workflow renames.
async function reviewedExceptions(git, base, target, paths, read) {
  if (!paths.length) return true;
  if (paths.some(path => !retiredAudioPath(path) && path !== 'README.md' && !titleOnlyWorkflows.has(path))) return false;
  const commits = git('--literal-pathspecs', 'log', '--first-parent', '--format=%H', base + '..' + target, '--', ...paths).trim().split('\n');
  if (!commits.every(isSha)) return false;
  for (const commit of commits) {
    const change = await mergedIntent(commit, read);
    if (change.deploy) return false;
  }
  return true;
}

function requireCoveredPlan(earlier, plan, rev) {
  const missing = [...earlier.services.filter(role => !plan.services.includes(role)),
    ...earlier.database.migrations.filter(file => !plan.database.migrations.includes(file))];
  const missingConfig = earlier.configuration?.changes?.some(change => !plan.configuration?.changes?.some(item =>
    item.key === change.key && item.operation === change.operation && item.required === change.required && item.hasDefault === change.hasDefault
    && change.roles.every(role => item.roles.includes(role))));
  const missingDependency = earlier.dependencies?.some(dependency => !plan.dependencies?.some(item => item.name === dependency.name));
  const missingEvidence = (earlier.database.preflightSql && !plan.database.preflightSql)
    || (earlier.database.verifySql && !plan.database.verifySql)
    || (earlier.database.compatibilityEvidence && !plan.database.compatibilityEvidence)
    || (earlier.database.dataChange?.mode && earlier.database.dataChange.mode !== 'none'
      && earlier.database.dataChange.mode !== plan.database.dataChange?.mode)
    || (earlier.configuration?.mode === 'candidate' && plan.configuration?.mode !== 'candidate')
    || (earlier.configuration?.verifyFile && !plan.configuration?.verifyFile)
    || (earlier.smoke === 'authenticated' && plan.smoke !== 'authenticated');
  const missingWindow = earlier.rollout?.mode === 'maintenance' && plan.rollout?.mode !== 'maintenance';
  const priorConditions = earlier.id !== plan.id && (earlier.rollout?.pendingPrerequisites?.some(
    condition => !plan.rollout?.pendingPrerequisites?.includes(condition))
    || Object.entries(earlier.compatibility ?? {}).some(([key, value]) => value === false && plan.compatibility?.[key] !== false));
  const missingBackfill = earlier.backfill?.required && (!plan.backfill?.required || !plan.backfill.reference);
  if (missing.length || missingConfig || missingDependency || missingEvidence || missingWindow || missingBackfill || priorConditions) {
    const names = missing.filter(name => /^(?:worker|scheduler|api-server|admin|h5|web|[0-9]{4}_[a-z0-9_]+\.sql)$/.test(name));
    const detail = names.length ? `缺少 ${names.join('、')}。` : '请复核配置、依赖、验收和维护前提。';
    fail('TEST_RELEASE_CUMULATIVE_PLAN_REQUIRED', `当前清单未覆盖较早的发布清单 ${rev}。${detail}`);
  }
}

// A later cumulative plan may repeat roles from an earlier, fully reverted PR.
// Check each role when it first appears, and keep operational checks for active plans.
function checkPendingPlans(git, changes, plan, revisions) {
  const remaining = new Set(changes);
  let previousServices = [];
  for (const rev of revisions.toReversed()) {
    const earlier = JSON.parse(git('show', rev + ':' + planPath));
    const parent = git('rev-parse', rev + '^1').trim();
    const paths = changedSince(git, parent, rev)
      .filter(path => path !== planPath && !noApplicationChange(path) && !voicePath(path));
    const services = earlier.services.filter(role => !previousServices.includes(role));
    previousServices = earlier.services;
    if (paths.length && paths.every(path => !remaining.has(path))) continue;
    requireCoveredPlan({ ...earlier, services }, plan, rev);
  }
}

export function checkMainPlans(plan, cwd = process.cwd()) {
  const git = (...args) => historyGit(cwd, ...args);
  const target = git('rev-parse', 'HEAD').trim();
  const changes = changedSince(git, plan.baseRevision, target);
  const revisions = git('log', '--first-parent', '--format=%H', plan.baseRevision + '..' + target, '--', planPath)
    .trim().split('\n').filter(Boolean);
  checkPendingPlans(git, changes, plan, revisions.slice(1));
}

export async function reconcileTestRelease(context, intent, read, cwd = process.cwd(), loadState = readAppliedReleases) {
  const target = context.expectedTargetSha;
  const git = (...args) => historyGit(cwd, ...args);
  if (!isSha(target) || git('rev-parse', '--is-shallow-repository').trim() !== 'false') fail('TEST_RELEASE_RECOVERY_HISTORY_UNVERIFIED');
  const hasVoice = Boolean(git('ls-tree', target, '--', 'services/voiceprint').trim());
  const state = await loadState(read, { voiceprint: hasVoice, inspectedRun: context.inspectedRun, laneAt: sha => {
    if (!isSha(sha)) fail('TEST_RELEASE_ENVIRONMENT_STATE_UNVERIFIED');
    return execFileSync('python3', ['-I', scopeScript, cwd, sha], { encoding: 'utf8' }).trim();
  } });
  if (!hasVoice && (intent.lane === 'voiceprint' || git('ls-tree', state.server.sha, '--', 'services/voiceprint').trim())) fail('TEST_RELEASE_VOICEPRINT_RETIREMENT_REQUIRED');
  // A recovery plan may explicitly start from the inspected attempt. Node01
  // still requires this exact SHA and every live role digest under its lock.
  const candidatePlan = JSON.parse(git('show', target + ':' + planPath));
  const base = state.inspected?.lane === 'server' && candidatePlan.baseRevision === state.inspected.sha
    ? state.inspected.sha : state.server.sha;
  const changes = changedSince(git, base, target);
  const voiceChanges = hasVoice ? changedSince(git, state.voiceprint.sha, target, voicePaths) : [];
  const runtime = changes.filter(path => !noApplicationChange(path) && !voicePath(path));
  const serverPending = changes.includes(planPath) || !await reviewedExceptions(git, base, target, runtime, read);
  if (serverPending) {
    const revisions = git('log', '--first-parent', '--format=%H', base + '..' + target, '--', planPath).trim().split('\n');
    if (!revisions.every(isSha) || !changes.includes(planPath)) fail('TEST_RELEASE_PLAN_UPDATE_REQUIRED');
    const latest = revisions[0];
    if (latest !== target) {
      if ((await mergedIntent(latest, read)).reason !== 'reviewed-release-plan') fail('TEST_RELEASE_PLAN_UPDATE_REQUIRED');
      const later = runtimeSinceReview(git, latest, target).filter(path => !voicePath(path));
      if (!await reviewedExceptions(git, latest, target, later, read)) fail('TEST_RELEASE_PLAN_UPDATE_REQUIRED');
    }
    const plan = candidatePlan;
    if (plan.baseRevision !== base || !Array.isArray(plan.services) || !Array.isArray(plan.database?.migrations)) {
      fail('TEST_RELEASE_CUMULATIVE_PLAN_REQUIRED', `请按实际部署基准 ${base} 核对累计清单。`);
    }
    for (const rev of revisions.slice(1)) {
      if ((await mergedIntent(rev, read)).reason !== 'reviewed-release-plan') fail('TEST_RELEASE_PLAN_UPDATE_REQUIRED');
    }
    checkPendingPlans(git, changes, plan, revisions.slice(1));
  }
  const voicePending = voiceChanges.length > 0 && !await reviewedExceptions(git, state.voiceprint.sha, target, voiceChanges, read);
  const requiresWeb = receipt => !receipt.services?.length || receipt.services.includes('web');
  const requiresH5 = receipt => !receipt.services?.length || receipt.services.some(role => role === 'h5' || role === 'api-server');
  const lane = intent.lane === 'voiceprint' && voicePending ? 'voiceprint' : serverPending ? 'server' : undefined;
  if (lane) {
    if (state.inspected && state.inspected.lane !== lane) fail('TEST_RELEASE_REMOTE_RESULT_PENDING');
    const otherLane = lane === 'server' ? 'voiceprint' : 'server';
    const other = state[otherLane];
    const outstanding = lane === 'server' ? voicePending : serverPending;
    return { deploy: true, lane, reason: lane === 'voiceprint' ? intent.reason : 'reviewed-release-plan',
      ...(other?.verified && { otherLane, otherSha: other.sha }), ...(outstanding && { pendingLane: otherLane }),
      ...(other && !other.verified && !outstanding && { otherPublic: other, publicH5: requiresH5(other), publicWeb: requiresWeb(other) }) };
  }
  if (voicePending) fail('TEST_RELEASE_VOICEPRINT_UPDATE_PENDING');
  if (state.inspected) fail('TEST_RELEASE_REMOTE_RESULT_PENDING');
  const unchecked = [state.server, state.voiceprint].filter(entry => entry && !entry.verified);
  if (unchecked.length) return { deploy: false, reason: 'public-verification-required',
    publicSha: unchecked[0].sha, publicLane: unchecked[0].lane, publicRun: unchecked[0].runId,
    publicH5: unchecked.some(requiresH5), publicWeb: unchecked.some(requiresWeb),
    ...(unchecked[1] && { otherPublic: unchecked[1] }) };
  const checkpoint = state.anchorId && state.server.verified && state.voiceprint?.verified
    ? `${state.anchorId} · ${state.server.sha} · ${state.voiceprint.sha}` : undefined;
  return { deploy: false, reason: 'no-application-change', ...(checkpoint && { checkpoint }) };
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
export async function resolveTestReleaseTrigger(context, token, fetchImpl = fetch, reconcile = reconcileTestRelease) {
  const revision = await resolveTestReleaseRevision(context, token, fetchImpl);
  const read = githubReader(token, fetchImpl);
  const selected = { ...context, expectedTargetSha: revision.targetSha };
  const currentIntent = await testReleaseIntent(selected, read);
  const intent = await reconcile(selected, currentIntent, read);
  if (context.maintenanceRun && (!intent.deploy || intent.lane === 'voiceprint')) fail('TEST_RELEASE_MAINTENANCE_PLAN_REQUIRED');
  if (!intent.deploy) return { ...revision, ...intent };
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
  if (result.publicSha) return header + `集群已应用 \`${result.publicSha}\`，本次仅复查该版本的公网入口。\n`;
  if (result.deploy) return header + (result.lane === 'voiceprint'
    ? '声纹候选和 CI 已核对，进入独立发布。\n'
    : result.maintenanceRun ? '负责人、候选和 CI 已核对，进入测试 K8s 集群维护预检。\n'
      : '候选和 CI 已核对，进入测试 K8s 集群部署。部署结果见后续任务。\n')
    + (result.pendingLane ? `另有待发布变更 ${result.pendingLane}，本次结束后仍需处理。\n` : '');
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
    await appendFile(process.env.GITHUB_OUTPUT, `other_lane=${result.otherLane ?? ''}\nother_sha=${result.otherSha ?? ''}\npending_lane=${result.pendingLane ?? ''}\npublic_sha=${result.publicSha ?? ''}\npublic_lane=${result.publicLane ?? ''}\npublic_run=${result.publicRun ?? ''}\n`);
    if (result.checkpoint) await appendFile(process.env.GITHUB_OUTPUT, `checkpoint=${result.checkpoint}\n`);
    await appendFile(process.env.GITHUB_OUTPUT, `public_h5=${result.publicH5 ?? ''}\npublic_web=${result.publicWeb ?? ''}\nother_public_lane=${result.otherPublic?.lane ?? ''}\nother_public_sha=${result.otherPublic?.sha ?? ''}\nother_public_run=${result.otherPublic?.runId ?? ''}\n`);
    console.log(JSON.stringify({ status: result.deploy ? 'candidate-verified' : 'skipped', ...result }));
    if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, formatTestReleaseSummary(result));
    if (context.eventName === 'workflow_dispatch' && !result.deploy && result.automaticReleaseReady === false) fail('TEST_RELEASE_PREREQUISITES_REQUIRED');
  } catch (error) {
    const code = /^TEST_RELEASE_[A-Z_]+$/.test(error?.message) ? error.message : 'TEST_RELEASE_TRIGGER_FAILED';
    const messages = {
      TEST_RELEASE_REMOTE_RESULT_PENDING: '上一次远端调用结果待核实。请先检查原云助手调用、实际镜像和迁移账本，再用准确候选与原运行 ID 恢复。',
      TEST_RELEASE_CUMULATIVE_PLAN_REQUIRED: '待发布变更需要一份覆盖累计影响的已审清单。',
      TEST_RELEASE_VOICEPRINT_UPDATE_PENDING: '声纹仍有未部署变更。请准备独立声纹候选并核对其准确提交的声纹 push CI。',
      TEST_RELEASE_VOICEPRINT_RETIREMENT_REQUIRED: '声纹服务目录被移除，请先审查服务退役和调用方迁移。',
      TEST_RELEASE_ENVIRONMENT_STATE_UNVERIFIED: '未能从测试环境部署回执确认实际版本，发布已停止。',
    };
    console.error(JSON.stringify({ status: 'failed', code }));
    if (messages[code] && process.env.GITHUB_STEP_SUMMARY) {
      await appendFile(process.env.GITHUB_STEP_SUMMARY, `## 测试发布待处理\n\n${messages[code]} ${error.detail ?? ''}\n`);
    }
    process.exitCode = 1;
  }
}
