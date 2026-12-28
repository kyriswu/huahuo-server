import { describe, expect, it } from 'vitest';
// @ts-expect-error Release tooling uses dependency-free JavaScript.
import { testReleaseIntent, readTestReleaseReadiness, formatTestReleaseSummary, maintenanceRequest, requestedReleaseContext, resolveTestReleaseTrigger, verifyVoiceprintCi } from '../../scripts/release/test-release-trigger.mjs';
const repo = 'kyriswu/huahuo-server', control = 'a'.repeat(40), target = 'b'.repeat(40);
const voiceprintRun = { id: 31, head_sha: target, head_branch: 'test', event: 'push', path: '.github/workflows/voiceprint-ci.yml',
  status: 'completed', conclusion: 'success', head_repository: { full_name: repo } };
const context = () => ({ repository: repo, eventName: 'workflow_run', ref: 'refs/heads/main', controlSha: control, expectedTargetSha: target,
  trigger: { id: 17, path: '.github/workflows/release-smoke-check.yml', head_sha: target, head_branch: 'test', event: 'push', status: 'completed', conclusion: 'success', head_repository: { full_name: repo } } });
const readyPlan = () => ({ version: 1, id: 'fixture-release', baseRevision: 'c'.repeat(40),
  compatibility: { database: true, api: true, tasks: true, configuration: true } });
// These source/compatibility fixtures have no Git history. The cumulative
// decision has a separate suite with a real first-parent repository.
const selectedIntent = (_context: unknown, intent: unknown) => intent;
function planContent(value: unknown) {
  const bytes = Buffer.from(JSON.stringify(value));
  return { type: 'file', path: 'scripts/release/plan.json', encoding: 'base64', size: bytes.length, content: bytes.toString('base64') };
}
function fixture(files: { filename: string; previous_filename?: string; status?: string; additions?: number; deletions?: number; patch?: string }[]) {
  const pr = { number: 9, merged: true, merged_at: '2026-11-15T00:00:00Z', merge_commit_sha: target, changed_files: files.length,
    base: { ref: 'test', repo: { full_name: repo } }, head: { repo: { full_name: repo } } };
  const read = async (path: string) => path.includes('/commits/') ? [pr] : path.includes('/files?') ? files : pr;
  return { pr, read };
}
describe('native test deployment intent (read-only API fixtures)', () => {
  it('pins recovery to the supplied test SHA and stops when test moves', async () => {
    const env = { GITHUB_REPOSITORY: repo, GITHUB_EVENT_NAME: 'workflow_dispatch',
      GITHUB_REF: 'refs/heads/main', GITHUB_SHA: control, REQUESTED_OPERATION: 'recover' };
    expect((await requestedReleaseContext(env)).expectedTargetSha).toBeUndefined();
    await expect(requestedReleaseContext({ ...env, REQUESTED_TEST_SHA: 'test' }))
      .rejects.toThrow('TEST_RELEASE_SOURCE_NOT_VERIFIED');
    const pinned = await requestedReleaseContext({ ...env, REQUESTED_TEST_SHA: target });
    expect(pinned.expectedTargetSha).toBe(target);
    await expect(requestedReleaseContext({ ...env, INSPECTED_RUN: '40' })).rejects.toThrow('REMOTE_RESULT_PENDING');
    await expect(requestedReleaseContext({ ...env, REQUESTED_TEST_SHA: target, INSPECTED_RUN: '40' }))
      .resolves.toMatchObject({ expectedTargetSha: target, inspectedRun: '40' });
    await expect(requestedReleaseContext({ ...env, REQUESTED_TEST_SHA: target, INSPECTED_RUN: '42,40' }))
      .resolves.toMatchObject({ expectedTargetSha: target, inspectedRun: '42,40' });
    for (const invalid of ['40,40', '40,', '40, 41', '40,x', '1,2,3,4,5,6,7,8,9']) {
      await expect(requestedReleaseContext({ ...env, REQUESTED_TEST_SHA: target, INSPECTED_RUN: invalid }))
        .rejects.toThrow('REMOTE_RESULT_PENDING');
    }
    const request = async (url: string) => ({ ok: true, json: async () => url.endsWith('/main')
      ? { ref: 'refs/heads/main', object: { type: 'commit', sha: control } }
      : { ref: 'refs/heads/test', object: { type: 'commit', sha: 'c'.repeat(40) } } });
    await expect(resolveTestReleaseTrigger(pinned, 'synthetic-token', request))
      .rejects.toThrow('TEST_RELEASE_SOURCE_NOT_VERIFIED');
  });

  it('rejects the retired confirmation operation even from the owner', () => {
    const dispatch = { ...context(), eventName: 'workflow_dispatch' };
    const confirmation = { REQUESTED_OPERATION: 'confirm-maintenance', GITHUB_ACTOR_ID: '5120703', GITHUB_ACTOR: 'kyriswu',
      REQUEST_TRIGGERING_ACTOR: 'kyriswu', GITHUB_RUN_ATTEMPT: '1', GITHUB_RUN_ID: '42', REQUESTED_TEST_SHA: target };
    expect(() => maintenanceRequest(confirmation, dispatch)).toThrow('TEST_RELEASE_MAINTENANCE_NOT_AUTHORIZED');
  });
  it.each([
    { actor: '123', attempt: '1', sha: target },
    { actor: '5120703', attempt: '2', sha: target },
    { actor: '5120703', attempt: '1', sha: 'test' },
  ])('rejects maintenance with an invalid identity, attempt or SHA', ({ actor, attempt, sha }) => {
    expect(() => maintenanceRequest({ REQUESTED_OPERATION: 'maintenance', GITHUB_ACTOR_ID: actor, GITHUB_ACTOR: 'kyriswu',
      REQUEST_TRIGGERING_ACTOR: 'kyriswu', GITHUB_RUN_ATTEMPT: attempt, GITHUB_RUN_ID: '42', REQUESTED_TEST_SHA: sha },
    { ...context(), eventName: 'workflow_dispatch' })).toThrow('TEST_RELEASE_MAINTENANCE_NOT_AUTHORIZED');
  });
  it('pins the owner approval to the candidate and refuses a moved test branch', async () => {
    const approval = maintenanceRequest({ REQUESTED_OPERATION: 'maintenance', GITHUB_ACTOR_ID: '5120703', GITHUB_ACTOR: 'kyriswu',
      REQUEST_TRIGGERING_ACTOR: 'kyriswu', GITHUB_RUN_ATTEMPT: '1', GITHUB_RUN_ID: '42', REQUESTED_TEST_SHA: target },
    { ...context(), eventName: 'workflow_dispatch' });
    expect(approval).toEqual({ sha: target, run: '42' });
    const request = async (url: string) => ({ ok: true, json: async () => url.endsWith('/main')
      ? { ref: 'refs/heads/main', object: { type: 'commit', sha: control } }
      : { ref: 'refs/heads/test', object: { type: 'commit', sha: 'c'.repeat(40) } } });
    await expect(resolveTestReleaseTrigger({ ...context(), eventName: 'workflow_dispatch',
      expectedTargetSha: approval.sha, maintenanceRun: approval.run }, 'synthetic-token', request))
      .rejects.toThrow('TEST_RELEASE_SOURCE_NOT_VERIFIED');
  });
  it('requires a new owner-confirmed window when resuming an inspected maintenance attempt', async () => {
    const env = { GITHUB_REPOSITORY: repo, GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main', GITHUB_SHA: control,
      REQUESTED_OPERATION: 'maintenance', REQUESTED_TEST_SHA: target, GITHUB_RUN_ID: '45', GITHUB_RUN_ATTEMPT: '1',
      GITHUB_ACTOR: 'kyriswu', GITHUB_ACTOR_ID: '5120703', REQUEST_TRIGGERING_ACTOR: 'kyriswu', INSPECTED_RUN: '44' };
    await expect(requestedReleaseContext(env)).resolves.toMatchObject({ expectedTargetSha: target, maintenanceRun: '45', inspectedRun: '44' });
    await expect(requestedReleaseContext({ ...env, INSPECTED_RUN: '44,42' })).rejects.toThrow('REMOTE_RESULT_PENDING');
    await expect(requestedReleaseContext({ ...env, GITHUB_ACTOR_ID: '23' })).rejects.toThrow('MAINTENANCE_NOT_AUTHORIZED');
  });
  it.each([true, false])('reads compatibility only from the exact tested commit (ready=%s)', async ready => {
    const plan = readyPlan(); plan.compatibility.api = ready;
    const paths: string[] = [];
    expect(await readTestReleaseReadiness(target, async (path: string) => {
      paths.push(path); return planContent(plan);
    })).toMatchObject({ automaticReleaseReady: ready, incompatible: ready ? [] : ['api'] });
    expect(paths).toEqual([`/contents/scripts/release/plan.json?ref=${target}`]);
  });
  it.each([
    { ...planContent(readyPlan()), type: 'symlink' },
    { ...planContent(readyPlan()), path: 'unreviewed.json' },
    { ...planContent(readyPlan()), size: 65537 },
    { ...planContent(readyPlan()), content: 'invalid!' },
    planContent({ ...readyPlan(), compatibility: { api: true } }),
    planContent({ ...readyPlan(), compatibility: { ...readyPlan().compatibility, api: 'false' } }),
  ])('fails closed for malformed candidate readiness (%#)', async content => {
    await expect(readTestReleaseReadiness(target, async () => content)).rejects.toThrow('TEST_RELEASE_PLAN_NOT_VERIFIED');
  });
  it.each(['workflow_run', 'workflow_dispatch'])('never requests cloud work for incompatible %s', async eventName => {
    const c = { ...context(), eventName }, f = fixture([{ filename: 'scripts/release/plan.json' }]);
    const plan = readyPlan(); plan.compatibility.api = false;
    const urls: string[] = [];
    const request = async (url: string) => {
      urls.push(url);
      return { ok: true, json: async () => url.endsWith('/main') ? { ref: 'refs/heads/main', object: { type: 'commit', sha: control } }
        : url.endsWith('/test') ? { ref: 'refs/heads/test', object: { type: 'commit', sha: target } }
          : url.includes('/actions/workflows/') ? { workflow_runs: [c.trigger] }
            : url.includes('/contents/') ? planContent(plan)
              : f.read(url.replace('https://api.github.com/repos/' + repo, '')) };
    };
    const result = resolveTestReleaseTrigger(c, 'synthetic-token', request, selectedIntent);
    await expect(result).resolves.toMatchObject({ deploy: false, reason: 'release-prerequisites-required', automaticReleaseReady: false });
    expect(urls.every(url => url.startsWith('https://api.github.com/repos/' + repo + '/'))).toBe(true);
  });
  it('holds an explicitly planned maintenance window even if all compatibility flags are true', async () => {
    const plan = { ...readyPlan(), rollout: { mode: 'maintenance', impact: 'old writers', steps: 'wait for drain', recovery: 'inspect ledger' } };
    const decision = await readTestReleaseReadiness(target, async () => planContent(plan));
    expect(decision).toMatchObject({ mode: 'maintenance', automaticReleaseReady: false });
    expect(formatTestReleaseSummary({ ...decision, reason: 'maintenance-approval-required', targetSha: target, deploy: false }))
      .toContain('等待维护窗口');
  });
  it('approves the exact RAG maintenance plan and refuses changes to its scope', async () => {
    const id = '20261214-rag-file-version-order';
    const plan = { ...readyPlan(), id, services: ['worker', 'scheduler', 'api-server', 'admin'],
      compatibility: { ...readyPlan().compatibility, database: false },
      rollout: { mode: 'maintenance', impact: 'old writers', steps: 'drain', recovery: 'check ledger' },
      database: { migrations: ['0046_kb_empty_plan_reason.sql', '0047_rag_file_source_versions.sql'],
        preflightSql: `scripts/release/changes/${id}/preflight-db.sql` } };
    const readiness = (candidate: unknown) => readTestReleaseReadiness(target, async () => planContent(candidate));
    await expect(readiness(plan)).resolves.toMatchObject({ maintenanceTarget: 47, automaticReleaseReady: false });
    for (const changed of [
      { ...plan, id: 'other-release' },
      { ...plan, services: [...plan.services.slice(0, -1), 'h5'] },
      { ...plan, database: { ...plan.database, preflightSql: 'other.sql' } },
      { ...plan, database: { ...plan.database, migrations: [...plan.database.migrations, '0048_unapproved.sql'] } },
      { ...plan, rollout: { ...plan.rollout, pendingPrerequisites: ['pause external clients'] } },
    ]) {
      const result = await readiness(changed);
      expect(result.automaticReleaseReady).toBe(false);
      expect(result).not.toHaveProperty('maintenanceTarget');
    }
  });
  it('admits the queue reset only with its exact migration and incompatible task/config flags', async () => {
    const id = 'worker-queue-isolation';
    const plan = { ...readyPlan(), id, services: ['worker', 'scheduler', 'api-server', 'admin'],
      compatibility: { database: false, api: true, tasks: false, configuration: false },
      rollout: { mode: 'maintenance', impact: 'retired queue names', steps: 'pause', recovery: 'roll forward' },
      database: { migrations: ['0052_isolate_worker_queues.sql'],
        preflightSql: `scripts/release/changes/${id}/preflight-db.sql` } };
    const readiness = (candidate: unknown) => readTestReleaseReadiness(target, async () => planContent(candidate));
    await expect(readiness(plan)).resolves.toMatchObject({ maintenanceTarget: 52, automaticReleaseReady: false });
    for (const key of ['database', 'api', 'tasks', 'configuration'] as const) {
      const other = { ...plan, compatibility: { ...plan.compatibility, [key]: !plan.compatibility[key] } };
      expect(await readiness(other)).not.toHaveProperty('maintenanceTarget');
    }
    expect(await readiness({ ...plan, database: { ...plan.database, migrations: ['0052_another.sql'] } }))
      .not.toHaveProperty('maintenanceTarget');
  });
  it('requires the approved task closure maintenance even with compatible database changes', async () => {
    const id = '20261220-task-closure';
    const plan = { ...readyPlan(), id, services: ['worker', 'scheduler', 'api-server', 'admin'],
      compatibility: { database: true, api: true, tasks: false, configuration: true },
      rollout: { mode: 'maintenance', impact: 'task receipts', steps: 'pause', recovery: 'roll forward' },
      database: { migrations: ['0070_task_outbox_open_order.sql'],
        preflightSql: `scripts/release/changes/${id}/preflight-db.sql` } };
    const readiness = (candidate: unknown) => readTestReleaseReadiness(target, async () => planContent(candidate));
    await expect(readiness(plan)).resolves.toMatchObject({ maintenanceTarget: 70, automaticReleaseReady: false });
    for (const key of ['database', 'api', 'tasks', 'configuration'] as const) {
      const other = { ...plan, compatibility: { ...plan.compatibility, [key]: !plan.compatibility[key] } };
      expect(await readiness(other)).not.toHaveProperty('maintenanceTarget');
    }
  });
  it('shows the exact incompatible areas and waits for outstanding prerequisites', async () => {
    const plan = { ...readyPlan(), rollout: { mode: 'staged', impact: 'old clients', steps: 'phase 2', recovery: 'keep phase 1',
      pendingPrerequisites: ['确认仍受支持的客户端'] } };
    plan.compatibility.database = false;
    plan.compatibility.api = false;
    const decision = await readTestReleaseReadiness(target, async () => planContent(plan));
    expect(decision).toMatchObject({ automaticReleaseReady: false, pendingPrerequisites: 1 });
    const summary = formatTestReleaseSummary({ ...decision, reason: 'release-prerequisites-required', targetSha: target, deploy: false });
    expect(summary).toContain('等待前置条件');
    expect(summary).toContain('数据库、API');
    expect(summary).toContain('本次未写库、未更新容器');
  });
  it('keeps compatible automatic deployment enabled after exact CI and plan checks', async () => {
    const c = context(), f = fixture([{ filename: 'scripts/release/plan.json' }]);
    const request = async (url: string) => ({ ok: true, json: async () => url.endsWith('/main') ? { ref: 'refs/heads/main', object: { type: 'commit', sha: control } }
      : url.endsWith('/test') ? { ref: 'refs/heads/test', object: { type: 'commit', sha: target } }
        : url.includes('/actions/workflows/') ? { workflow_runs: [c.trigger] }
          : url.includes('/contents/') ? planContent(readyPlan())
            : f.read(url.replace('https://api.github.com/repos/' + repo, '')) });
    await expect(resolveTestReleaseTrigger(c, 'synthetic-token', request, selectedIntent)).resolves.toMatchObject({ deploy: true, automaticReleaseReady: true });
  });
  it('deploys a merged PR that updates the reviewed release plan', async () => {
    await expect(testReleaseIntent(context(), fixture([{ filename: 'scripts/release/plan.json' }, { filename: 'src/business.ts' }]).read))
      .resolves.toEqual({ deploy: true, reason: 'reviewed-release-plan' });
  });
  const removedAudioFiles = [
    { filename: '.github/workflows/audio-extractor-ci.yml', status: 'removed' },
    { filename: 'services/audio-extractor/service/main.go', status: 'removed' },
    { filename: 'README.md', status: 'modified' },
  ];
  it.each(['workflow_run', 'workflow_dispatch'])('skips the retired audio source deletion for %s', async eventName => {
    const files = fixture(removedAudioFiles);
    await expect(testReleaseIntent({ ...context(), eventName }, files.read))
      .resolves.toEqual({ deploy: false, reason: 'retired-audio-removal' });
  });
  it.each([
    { filename: 'services/audio-extractor/service/new.go', status: 'added' },
    { filename: 'scripts/release/plan.json', status: 'modified' },
    { filename: 'README.md', previous_filename: 'Dockerfile', status: 'renamed' },
    { filename: 'native/audio-extractor/main.c', status: 'removed' },
  ])('rejects other changes bundled with retired audio deletion ($filename)', async file => {
    for (const eventName of ['workflow_run', 'workflow_dispatch']) {
      await expect(testReleaseIntent({ ...context(), eventName }, fixture([...removedAudioFiles, file]).read))
        .rejects.toThrow('TEST_RELEASE_RETIRED_AUDIO_CHANGE');
    }
  });
  it.each(['workflow_run','workflow_dispatch'])('selects the independent workload on the existing Node01 command for %s', async eventName => {
    const files = ['services/voiceprint/Dockerfile', 'services/voiceprint/app.py',
      '.github/workflows/voiceprint-ci.yml',
      'docs/voiceprint.md'].map(filename => ({ filename }));
    await expect(testReleaseIntent({ ...context(), eventName }, fixture(files).read))
      .resolves.toEqual({ lane: 'voiceprint', deploy: true, reason: 'independent-voiceprint-service' });
  });
  const workflowTitleChanges = [
    ['release-smoke-check.yml', 'Old CI', '检查并测试服务端代码'],
    ['voiceprint-ci.yml', 'Old voiceprint check', '测试声纹识别服务'],
    ['release-smoke.yml', 'Old API verification', '验证部署后的 API'],
  ].map(([name, before, after]) => ({
    filename: '.github/workflows/' + name, status: 'modified', additions: 1, deletions: 1,
    patch: `@@ -1,2 +1,2 @@\n-name: ${before}\n+name: ${after}\n `,
  }));
  it.each(['workflow_run', 'workflow_dispatch'])('skips a workflow naming PR for %s', async eventName => {
    const readiness = { filename: '.github/workflows/main-release-readiness.yml', status: 'modified' };
    await expect(testReleaseIntent({ ...context(), eventName }, fixture([...workflowTitleChanges, readiness]).read))
      .resolves.toEqual({ deploy: false, reason: 'no-application-change' });
  });
  it('keeps release review for incomplete or non-title changes in the voiceprint workflow', async () => {
    for (const edit of [
      { patch: undefined }, { additions: 2 },
      { patch: '@@ -1 +1 @@\n-  pull_request:\n+  push:' },
    ]) {
      const files = workflowTitleChanges.map(file => file.filename.endsWith('/voiceprint-ci.yml') ? { ...file, ...edit } : file);
      await expect(testReleaseIntent(context(), fixture(files).read)).rejects.toThrow('TEST_RELEASE_PLAN_UPDATE_REQUIRED');
    }
    await expect(testReleaseIntent(context(), fixture([...workflowTitleChanges, { filename: 'src/business.ts' }]).read))
      .rejects.toThrow('TEST_RELEASE_PLAN_UPDATE_REQUIRED');
  });
  it('checks the dedicated push CI on the exact tested SHA before releasing a voiceprint image', async () => {
    const files = fixture([{ filename: 'services/voiceprint/app.py' }]);
    const read = async (url: string) => ({ ok: true, json: async () => {
      if (url.endsWith('/main')) return { ref: 'refs/heads/main', object: { type: 'commit', sha: control } };
      if (url.endsWith('/test')) return { ref: 'refs/heads/test', object: { type: 'commit', sha: target } };
      if (url.includes('/actions/workflows/')) return { workflow_runs: [context().trigger] };
      if (url.includes('/actions/runs?')) return { total_count: 1, workflow_runs: [voiceprintRun] };
      return files.read(url);
    } });
    await expect(resolveTestReleaseTrigger(context(), 'test-token', read, selectedIntent))
      .resolves.toMatchObject({ deploy: true, lane: 'voiceprint', targetSha: target });
  });
  it('waits for the dedicated CI after Server CI finishes first', async () => {
    const responses = [[], [{ ...voiceprintRun, status: 'in_progress' }], [voiceprintRun]];
    await verifyVoiceprintCi(target, async () => {
      const runs = responses.shift()!;
      return { total_count: runs.length, workflow_runs: runs };
    }, async () => {});
    expect(responses).toEqual([]);
  });
  it('fails on the latest failed run despite a previous success', async () => {
    const runs = [voiceprintRun, { ...voiceprintRun, id: 32, conclusion: 'failure' }];
    await expect(verifyVoiceprintCi(target, async () => ({ total_count: 2, workflow_runs: runs })))
      .rejects.toThrow('TEST_RELEASE_VOICEPRINT_CI_FAILED');
  });
  it('stops when the matching push CI never appears or the result list is incomplete', async () => {
    const unmatched = [ { ...voiceprintRun, head_sha: control }, { ...voiceprintRun, event: 'pull_request' } ];
    await expect(verifyVoiceprintCi(target, async () => ({ total_count: 2, workflow_runs: unmatched }), async () => {}))
      .rejects.toThrow('TEST_RELEASE_VOICEPRINT_CI_PENDING');
    await expect(verifyVoiceprintCi(target, async () => ({ total_count: 2, workflow_runs: [voiceprintRun] })))
      .rejects.toThrow('TEST_RELEASE_VOICEPRINT_CI_INVALID');
  });
  it.each(['src/business.ts', 'migrations/0016_voiceprint.sql', '.env.example', 'Dockerfile',
    '.github/workflows/test-server-release.yml', 'services/voiceprint/new.py', 'services/voiceprint/private/app.py',
    'services/voiceprint-other/app.py', 'deploy/k8s/voiceprint/release-from-node01.sh', 'deploy/k8s/voiceprint/k8s.yaml', 'deploy/k8s/voiceprint/unknown.sh'])('requires ordinary Server review for mixed voiceprint change %s', async filename => {
    await expect(testReleaseIntent(context(), fixture([{ filename: 'services/voiceprint/app.py' }, { filename }]).read))
      .rejects.toThrow('TEST_RELEASE_PLAN_UPDATE_REQUIRED');
  });
  it.each([
    ['src/business.ts', 'services/voiceprint/app.py'],
    ['services/voiceprint/engine.py', 'src/business.ts'],
    ['docs/overview.md', 'services/voiceprint/README.md'],
    ['services/voiceprint/testing.py', 'services/voiceprint/test_app.py'],
  ])('checks both sides of a rename from %s to %s', async (previous_filename, filename) => {
    await expect(testReleaseIntent(context(), fixture([{ previous_filename, filename }]).read))
      .rejects.toThrow('TEST_RELEASE_PLAN_UPDATE_REQUIRED');
  });
  it('fails closed when GitHub marks a rename but omits the previous path', async () => {
    const files = [{ filename: 'services/voiceprint/app.py', status: 'renamed' }];
    await expect(testReleaseIntent(context(), fixture(files).read)).rejects.toThrow('TEST_RELEASE_FILE_LIST_INCOMPLETE');
  });
  it('retains explicit Server release intent in a mixed voiceprint PR with a plan', async () => {
    const files = ['services/voiceprint/app.py', 'src/business.ts', 'scripts/release/plan.json'].map(filename => ({ filename }));
    await expect(testReleaseIntent(context(), fixture(files).read)).resolves.toEqual({ deploy: true, reason: 'reviewed-release-plan' });
  });
  it('does not deploy documentation, skill ownership or the known control-flow sync', async () => {
    const f = fixture([{ filename: 'docs/release.md' }, { filename: '.github/CODEOWNERS' }, { filename: '.agents/skills/huahuo-release/SKILL.md' }, { filename: 'scripts/release/test-release-trigger.mjs' }]);
    await expect(testReleaseIntent(context(), f.read)).resolves.toEqual({ deploy: false, reason: 'no-application-change' });
  });
  it('keeps host deployment-policy updates in control review without deploying the application', async () => {
    const files = ['scripts/release/deployment-policy.py', 'tests/unit/deployment-policy.test.ts', 'src/release/plan.ts', 'tests/unit/release-plan.test.ts'].map(filename => ({ filename }));
    await expect(testReleaseIntent(context(), fixture(files).read)).resolves.toEqual({ deploy: false, reason: 'no-application-change' });
  });
  it('treats ACK deployment files as control code and checks both sides of a rename', async () => {
    const filename = 'deploy/k8s/verify-from-ecs.sh';
    await expect(testReleaseIntent(context(), fixture([{ filename }]).read))
      .resolves.toEqual({ deploy: false, reason: 'no-application-change' });
    await expect(testReleaseIntent(context(), fixture([{ filename, previous_filename: 'src/business.ts' }]).read))
      .rejects.toThrow('TEST_RELEASE_PLAN_UPDATE_REQUIRED');
  });
  it('treats impact reporting files as CI-only and still requires a plan for mixed application changes', async () => {
    const files = ['.github/workflows/release-smoke-check.yml', '.github/release-impact/package.json',
      '.github/release-impact/pnpm-lock.yaml', '.github/release-impact/report.mjs', '.github/release-impact/report.test.mjs',
      '.github/release-impact/check-workload.rb', '.github/pull_request_template.md',
      'tests/integration/link-media-asr.test.ts'].map(filename => ({ filename }));
    await expect(testReleaseIntent(context(), fixture(files).read)).resolves.toEqual({ deploy: false, reason: 'no-application-change' });
    await expect(testReleaseIntent(context(), fixture([...files, { filename: 'src/modules/rag/jobs.ts' }]).read))
      .rejects.toThrow('TEST_RELEASE_PLAN_UPDATE_REQUIRED');
    await expect(testReleaseIntent(context(), fixture([{ filename: 'tests/integration/moved.test.ts', previous_filename: 'src/business.ts' }]).read))
      .rejects.toThrow('TEST_RELEASE_PLAN_UPDATE_REQUIRED');
  });
  it('accepts integration runner updates without an application rollout', async () => {
    const files = ['.github/workflows/release-smoke-check.yml', 'scripts/integration.mjs',
      'scripts/integration-groups.mjs'].map(filename => ({ filename }));
    await expect(testReleaseIntent(context(), fixture(files).read))
      .resolves.toEqual({ deploy: false, reason: 'no-application-change' });
    await expect(testReleaseIntent(context(), fixture([...files, { filename: 'src/business.ts' }]).read))
      .rejects.toThrow('TEST_RELEASE_PLAN_UPDATE_REQUIRED');
  });
  it.each(['src/business.ts', 'compose.yaml', '.env.example', 'migrations/0003_new.sql', 'scripts/release/unknown.mjs'])('requires an updated plan for %s', async filename => {
    for (const eventName of ['workflow_run', 'workflow_dispatch']) {
      await expect(testReleaseIntent({ ...context(), eventName }, fixture([{ filename }]).read))
        .rejects.toThrow('TEST_RELEASE_PLAN_UPDATE_REQUIRED');
    }
  });
  it('recognizes H5 test-only changes and checks the source of a rename into tests', async () => {
    await expect(testReleaseIntent(context(), fixture([{ filename: 'h5-ui/tests/layout.test.mjs' }]).read))
      .resolves.toEqual({ deploy: false, reason: 'no-application-change' });
    await expect(testReleaseIntent(context(), fixture([{ filename: 'h5-ui/tests/layout.test.mjs', previous_filename: 'h5-ui/src/graph/layout.js' }]).read))
      .rejects.toThrow('TEST_RELEASE_PLAN_UPDATE_REQUIRED');
  });
  it('does not hide application deletion behind a rename into docs', async () => {
    await expect(testReleaseIntent(context(), fixture([{ filename: 'docs/moved.ts', previous_filename: 'src/business.ts' }]).read)).rejects.toThrow('TEST_RELEASE_PLAN_UPDATE_REQUIRED');
  });
  it('fails closed for incomplete file lists', async () => {
    const f = fixture([{ filename: 'docs/a.md' }]); f.pr.changed_files = 2;
    await expect(testReleaseIntent(context(), f.read)).rejects.toThrow('TEST_RELEASE_FILE_LIST_INCOMPLETE');
  });
  it('skips a history-only merge only when its tree matches its first parent', async () => {
    const empty = fixture([]);
    const tree = 'd'.repeat(40);
    const read = (parentTree: string) => async (path: string) => {
      if (path === '/git/commits/' + target) return { sha: target, tree: { sha: tree }, parents: [{ sha: control }] };
      if (path === '/git/commits/' + control) return { sha: control, tree: { sha: parentTree } };
      return empty.read(path);
    };
    for (const eventName of ['workflow_run', 'workflow_dispatch']) {
      await expect(testReleaseIntent({ ...context(), eventName }, read(tree)))
        .resolves.toEqual({ deploy: false, reason: 'no-application-change' });
      await expect(testReleaseIntent({ ...context(), eventName }, read('e'.repeat(40))))
        .rejects.toThrow('TEST_RELEASE_FILE_LIST_INCOMPLETE');
    }
  });
  it('requires the PR to have merged into this repository test at the exact triggering SHA', async () => {
    const f = fixture([{ filename: 'scripts/release/plan.json' }]); f.pr.merge_commit_sha = control;
    await expect(testReleaseIntent(context(), f.read)).rejects.toThrow('TEST_RELEASE_MERGED_PR_REQUIRED');
  });
  it('preserves explicit manual recovery without pretending it is a CI event', async () => {
    const manual = { ...context(), eventName: 'workflow_dispatch' };
    await expect(testReleaseIntent(manual, fixture([{filename:'docs/operations.md'}]).read)).resolves.toEqual({ deploy: true, reason: 'explicit-dispatch' });
    await expect(testReleaseIntent(manual, fixture([{filename:'services/voiceprint/unknown.py'}]).read)).rejects.toThrow('TEST_RELEASE_PLAN_UPDATE_REQUIRED');
  });
  it('verifies source/CI without requesting cloud work for doc-only changes', async () => {
    const filename = 'docs/a.md';
    const c = context(), f = fixture([{ filename }]), urls: string[] = [];
    const request = async (url: string) => {
      urls.push(url);
      return { ok: true, json: async () => url.endsWith('/main') ? { ref: 'refs/heads/main', object: { type: 'commit', sha: control } }
        : url.endsWith('/test') ? { ref: 'refs/heads/test', object: { type: 'commit', sha: target } }
          : url.includes('/actions/workflows/') ? { workflow_runs: [c.trigger] }
            : f.read(url.replace('https://api.github.com/repos/' + repo, '')) };
    };
    await expect(resolveTestReleaseTrigger(c, 'synthetic-token', request, selectedIntent)).resolves.toMatchObject({ deploy: false, targetSha: target });
    expect(urls.every(url => url.startsWith('https://api.github.com/repos/' + repo + '/'))).toBe(true);
    expect(urls.some(url => url.includes('/actions/workflows/'))).toBe(true);
    expect(urls.some(url => url.includes('/contents/'))).toBe(false);
  });
});
