import { execFileSync } from 'node:child_process';
import { appendFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { resolveTestReleaseRevision } from './test-release-source.mjs';
import { githubReader, isSha, readReleaseEventContext, REPOSITORY, verifyCiTrigger } from './release-events.mjs';
const fail = code => { throw Error(code); };
const controlFiles = new Set([
  '.github/workflows/test-server-release.yml', '.github/workflows/main-release-readiness.yml',
  '.github/workflows/release-smoke-check.yml', '.github/release-impact/package.json',
  '.github/release-impact/pnpm-lock.yaml', '.github/release-impact/report.mjs',
  'scripts/release/release-events.mjs', 'scripts/release/test-release-source.mjs',
  'scripts/release/test-release-trigger.mjs', 'scripts/release/main-release-readiness.mjs',
  'scripts/release/deployment-policy.py', 'tests/unit/deployment-policy.test.ts',
  'src/release/plan.ts', 'tests/unit/release-plan.test.ts',
  'scripts/release/test-publish.mjs', 'tests/unit/test-publish.test.ts',
  'tests/unit/test-release-source.test.ts', 'tests/unit/release-events.test.ts',
  'tests/unit/test-release-trigger.test.ts', 'tests/unit/main-release-readiness.test.ts', 'tests/unit/ack-release-caller.test.ts',
  '.codex/config.toml', 'scripts/codegraph-worktree.sh',
]);
const noApplicationChange = path => controlFiles.has(path) || path.startsWith('docs/') || path.startsWith('.agents/skills/')
  || path.startsWith('deploy/k8s/')
  || ['.github/CODEOWNERS', '.gitignore', 'AGENTS.md'].includes(path);
const voiceprintWorkflow = '.github/workflows/voiceprint-ci.yml';
const audioExtractorWorkflow = '.github/workflows/audio-extractor-ci.yml';
const scopeScript = fileURLToPath(new URL('../../deploy/k8s/test-release-scope.py', import.meta.url));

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
    || pr.head?.repo?.full_name !== REPOSITORY || !Number.isSafeInteger(pr.changed_files) || pr.changed_files < 1) fail('TEST_RELEASE_MERGED_PR_REQUIRED');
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
  const paths = files.flatMap(file => [file.filename, ...(file.previous_filename ? [file.previous_filename] : [])]);
  const scope = execFileSync('python3', ['-I', scopeScript], {
    input: JSON.stringify(files.map(file => [file.filename, file.previous_filename ?? file.filename])), encoding: 'utf8',
  }).trim();
  if (scope === 'mixed-audio-extractor') fail('TEST_RELEASE_AUDIO_EXTRACTOR_MIXED_CHANGE');
  if (scope === 'audio-extractor') return { lane: 'audio-extractor', deploy: true, reason: 'independent-audio-extractor-service' };
  if (paths.includes('scripts/release/plan.json')) return { deploy: true, reason: 'reviewed-release-plan' };
  if (scope === 'voiceprint') return { lane: 'voiceprint', deploy: true, reason: 'independent-voiceprint-service' };
  if (scope !== 'server') fail('TEST_RELEASE_PLAN_UPDATE_REQUIRED');
  if (context.eventName === 'workflow_dispatch') return { deploy: true, reason: 'explicit-dispatch' };
  if (paths.every(noApplicationChange)) return { deploy: false, reason: 'no-application-change' };
  fail('TEST_RELEASE_PLAN_UPDATE_REQUIRED');
}

async function verifyIndependentCi(target, read, wait, workflow, errorPrefix, attempts = 60) {
  if (!isSha(target)) fail(errorPrefix + 'INVALID');
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt) await wait(10_000);
    const response = await read(`/actions/runs?branch=test&event=push&head_sha=${target}&per_page=100`);
    const runs = response?.workflow_runs;
    if (!Array.isArray(runs) || response.total_count !== runs.length) fail(errorPrefix + 'INVALID');
    const latest = runs.filter(run => run?.path === workflow && run.event === 'push' && run.head_branch === 'test'
      && run.head_sha === target && run.head_repository?.full_name === REPOSITORY && Number.isSafeInteger(run.id) && run.id > 0)
      .sort((a, b) => b.id - a.id)[0];
    if (latest?.status !== 'completed') continue;
    if (latest.conclusion !== 'success') fail(errorPrefix + 'FAILED');
    return;
  }
  fail(errorPrefix + 'PENDING');
}

export function verifyVoiceprintCi(target, read, wait = delay) {
  return verifyIndependentCi(target, read, wait, voiceprintWorkflow, 'TEST_RELEASE_VOICEPRINT_CI_');
}

async function verifyAudioExtractorCi({ targetSha, controlSha }, read) {
  const path = audioExtractorWorkflow;
  try {
    const [approved, candidate] = await Promise.all([controlSha, targetSha].map(sha => read(`/contents/${path}?ref=${sha}`)));
    if (![approved, candidate].every(file => file?.type === 'file' && file.path === path && isSha(file.sha))
      || approved.sha !== candidate.sha) fail('TEST_RELEASE_AUDIO_EXTRACTOR_CI_WORKFLOW_INVALID');
  } catch {
    fail('TEST_RELEASE_AUDIO_EXTRACTOR_CI_WORKFLOW_INVALID');
  }
  // Both native builds can take longer than Server CI on a cold runner.
  await verifyIndependentCi(targetSha, read, delay, path, 'TEST_RELEASE_AUDIO_EXTRACTOR_CI_', 180);
}

export async function resolveTestReleaseTrigger(context, token, fetchImpl = fetch) {
  const revision = await resolveTestReleaseRevision(context, token, fetchImpl);
  const read = githubReader(token, fetchImpl);
  const intent = await testReleaseIntent({ ...context, expectedTargetSha: revision.targetSha }, read);
  if (!intent.deploy) return { ...revision, ...intent };
  if (intent.lane === 'audio-extractor') {
    if (context.eventName !== 'workflow_dispatch' && context.audioExtractorAutoRelease !== true) {
      return { ...revision, ...intent, deploy: false, reason: 'audio-extractor-auto-release-disabled' };
    }
    await verifyAudioExtractorCi(revision, read);
    return { ...revision, ...intent };
  }
  if (intent.lane === 'voiceprint') {
    await verifyVoiceprintCi(revision.targetSha, read);
    return { ...revision, ...intent };
  }
  const automaticReleaseReady = await readAutomaticReleaseReadiness(revision.targetSha, read);
  if (!automaticReleaseReady && context.eventName === 'workflow_dispatch') fail('TEST_RELEASE_PREREQUISITES_REQUIRED');
  return { ...revision, ...intent, automaticReleaseReady,
    ...(!automaticReleaseReady ? { deploy: false, reason: 'release-prerequisites-required' } : {}) };
}

/** Read JSON at the exact tested commit; never execute candidate files on the trusted runner. */
export async function readAutomaticReleaseReadiness(target, read) {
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
  return keys.every(key => plan.compatibility[key] === true);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const context = await readReleaseEventContext();
    context.audioExtractorAutoRelease = process.env.TEST_ACK_AUDIO_EXTRACTOR_AUTO_RELEASE === 'true';
    const result = await resolveTestReleaseTrigger(context, process.env.GH_TOKEN);
    if (!process.env.GITHUB_ENV || !process.env.GITHUB_OUTPUT) fail('TEST_RELEASE_OUTPUT_REQUIRED');
    await appendFile(process.env.GITHUB_ENV, `TEST_RELEASE_SHA=${result.targetSha}\n`);
    await appendFile(process.env.GITHUB_OUTPUT, `deploy=${result.deploy}\ntarget_sha=${result.targetSha}\nlane=${result.lane ?? 'server'}\n`);
    console.log(JSON.stringify({ status: result.deploy ? 'candidate-verified' : 'skipped', ...result }));
    const summary = {
      'independent-voiceprint-service': 'Voiceprint source and CI verified for the existing Node01 release command.',
      'independent-audio-extractor-service': 'Audio Extractor source and CI verified for the existing Node01 release command.',
      'audio-extractor-auto-release-disabled': 'Automatic Audio Extractor deployment is disabled.',
      'release-prerequisites-required': 'Candidate review passed; this project has unmet release prerequisites. No cloud credentials or deployment command requested.',
    }[result.reason] ?? (result.deploy ? 'CI/source verified; entering the existing five-stage release.'
      : 'No application change; no cloud command or deployment executed.');
    if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY,
      `Test candidate: ${result.targetSha}\n\n${summary}\n`);
  } catch (error) {
    console.error(JSON.stringify({ status: 'failed', code: /^TEST_RELEASE_[A-Z_]+$/.test(error?.message) ? error.message : 'TEST_RELEASE_TRIGGER_FAILED' }));
    process.exitCode = 1;
  }
}
