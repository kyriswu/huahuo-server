import { pathToFileURL } from 'node:url';
import { githubReader, isSha, REPOSITORY } from './release-events.mjs';

const workflow = '.github/workflows/test-server-release.yml';
const repositoryId = 1415659399;
const roles = new Set(['worker', 'scheduler', 'api-server', 'admin', 'h5', 'web', 'voiceprint']);
const unknown = () => { throw Error('TEST_RELEASE_ENVIRONMENT_STATE_UNVERIFIED'); };
const pending = receipt => {
  const error = Error('TEST_RELEASE_REMOTE_RESULT_PENDING');
  if (receipt?.runId) error.detail = `原运行 ${receipt.runId}，服务 ${receipt.lane}，提交 ${receipt.sha}。`;
  throw error;
};
const positive = value => Number.isSafeInteger(value) && value > 0;

export function inspectedRunIds(value) {
  if (!value) return [];
  const ids = value.split(',');
  if (ids.length > 8 || ids.some(id => !/^[1-9]\d{0,15}$/.test(id) || !positive(Number(id)))
    || new Set(ids).size !== ids.length) pending();
  return ids;
}

// Environment deployments are created after the workflow owns the release lock.
// Their Git SHA identifies main. Only the checked Node01 receipt identifies test.
async function readDeployment(deployment, read, laneAt, checkPublic) {
  if (!positive(deployment?.id) || deployment.environment !== 'test' || deployment.ref !== 'main'
    || !isSha(deployment.sha) || deployment.performed_via_github_app?.slug !== 'github-actions') unknown();
  const statuses = await read(`/deployments/${deployment.id}/statuses?per_page=100`);
  if (!Array.isArray(statuses) || !statuses.length || statuses.length >= 100) unknown();
  const links = new Set(statuses.filter(status => status.state !== 'inactive').map(status => status.log_url));
  if (links.size !== 1) unknown();
  const link = [...links][0]?.match(/^https:\/\/github\.com\/kyriswu\/huahuo-server\/actions\/runs\/([1-9]\d{0,15})\/job\/([1-9]\d{0,15})$/);
  if (!link || !positive(Number(link[1])) || !positive(Number(link[2]))) unknown();
  const [run, job] = await Promise.all([read('/actions/runs/' + link[1]), read('/actions/jobs/' + link[2])]);
  if (run?.id !== Number(link[1]) || job?.id !== Number(link[2]) || job.run_id !== run.id
    || run.repository?.id !== repositoryId || run.head_repository?.id !== repositoryId
    || run.repository.full_name !== REPOSITORY || run.head_repository.full_name !== REPOSITORY
    || run.head_branch !== 'main' || job.head_branch !== 'main' || run.head_sha !== deployment.sha || job.head_sha !== deployment.sha
    || !positive(run.run_attempt) || !positive(job.run_attempt) || job.run_attempt > run.run_attempt) unknown();
  // The standalone smoke workflow also uses this environment, without a deployment command.
  if (run.path === '.github/workflows/release-smoke.yml') return;
  if (run.path !== workflow || !['workflow_dispatch', 'workflow_run'].includes(run.event)
    || !Array.isArray(job.steps)) unknown();
  const command = job.steps.find(step => step.name === '执行部署并核对测试 K8S 集群回执');
  if (!command) unknown();
  if (command.conclusion === 'skipped') return;
  const successful = job.steps.filter(step => step.conclusion === 'success').map(step => step.name);
  const candidate = successful.filter(name => /^发布候选 · [a-f0-9]{40}$/.test(name));
  const receipts = successful.filter(name => name.startsWith('部署回执 · '));
  if (candidate.length !== 1) pending();
  const sha = candidate[0].slice('发布候选 · '.length);
  const markers = successful.filter(name => name.startsWith('集群回执 · '));
  // A later push can supersede this candidate during its build. Only the
  // validated, run-bound host response can attest it reached no environment writes.
  if (successful.includes('写入前已停止 · ' + sha)) {
    if (markers.length || receipts.length) unknown();
    return;
  }
  const marker = markers[0]?.match(/^集群回执 · (server|voiceprint) · ([a-f0-9]{40}) · (sha256:[a-f0-9]{64})$/);
  if (markers.length && (markers.length !== 1 || !marker || marker[2] !== sha)) unknown();
  if (command.conclusion !== 'success' || (!marker && receipts.length !== 1)) {
    const lane = successful.find(name => /^发布服务 · (server|voiceprint)$/.test(name))?.split(' · ')[1] ?? laneAt?.(sha);
    if (!['server', 'voiceprint'].includes(lane)) pending();
    return { lane, sha, runId: run.id, uncertain: true, terminal: job.status === 'completed' && run.status === 'completed' };
  }
  const receipt = receipts[0]?.match(/^部署回执 · (\d{10}):(\d{10}):([a-z0-9,-]+)$/);
  if (receipts.length > 1 || (receipts.length && (!receipt || Number(receipt[2]) < Number(receipt[1])))) unknown();
  const services = receipt?.[3].split(',') ?? [];
  if (new Set(services).size !== services.length || !services.every(service => roles.has(service))
    || (services.includes('voiceprint') && services.length !== 1)) unknown();
  const timedLane = services[0] === 'voiceprint' ? 'voiceprint' : 'server';
  if (marker && services.length && marker[1] !== timedLane) unknown();
  const lane = marker?.[1] ?? timedLane;
  let verified = successful.includes('发布成功 · ' + sha);
  if (checkPublic && !verified && successful.includes('集群已更新 · ' + sha)) {
    const jobs = await read(`/actions/runs/${run.id}/jobs?filter=latest&per_page=100`);
    if (!Array.isArray(jobs?.jobs) || jobs.total_count !== jobs.jobs.length || jobs.jobs.length >= 100) unknown();
    verified = jobs.jobs.some(publicJob => publicJob.name === '核对已部署版本的公网入口'
      && publicJob.run_id === run.id && publicJob.head_sha === deployment.sha && publicJob.conclusion === 'success'
      && publicJob.steps?.some(step => step.name === '发布成功 · ' + sha && step.conclusion === 'success'));
  }
  // New controllers carry the other lane's verified checkpoint into this job.
  // An absent marker is normal for releases made before this change.
  const prior = successful.find(name => /^另一服务已验收 · (server|voiceprint) · [a-f0-9]{40}$/.test(name))?.split(' · ');
  return { lane, sha, verified, runId: run.id, services,
    ...(prior && prior[1] !== lane && { other: { lane: prior[1], sha: prior[2], verified: true } }) };
}

// A no-op creates no environment deployment. Its protected candidate job can
// reuse the same two verified baselines only while the newest deployment ID is unchanged.
async function recentEvidence(read, jobName, match) {
  try {
    const batch = await read('/actions/workflows/test-server-release.yml/runs?branch=main&status=success&per_page=3');
    for (const run of batch.workflow_runs) {
      if (!positive(run.id) || !positive(run.run_attempt) || run.head_branch !== 'main' || !isSha(run.head_sha)
        || run.path !== workflow || run.conclusion !== 'success' || run.repository?.id !== repositoryId
        || run.head_repository?.id !== repositoryId || !['workflow_run', 'workflow_dispatch'].includes(run.event)) continue;
      const list = await read(`/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`);
      if (list.total_count !== list.jobs?.length) continue;
      const jobs = list.jobs.filter(job => job.run_id === run.id && job.run_attempt === run.run_attempt && job.head_sha === run.head_sha
        && job.name === jobName && job.conclusion === 'success');
      if (jobs.length !== 1) continue;
      const value = match(jobs[0].steps.filter(step => step.conclusion === 'success').map(step => step.name));
      if (value) return value;
    }
  } catch { /* Missing historical metadata falls back to the original environment receipts. */ }
}

function checkedBaselines(read, deploymentId) {
  const prefix = '已核实测试基准 · ' + deploymentId + ' · ';
  return recentEvidence(read, '核对测试发布条件', steps => {
    const markers = steps.filter(name => name.startsWith(prefix));
    const shas = markers.length === 1 ? markers[0].slice(prefix.length).split(' · ') : [];
    if (shas.length === 2 && shas.every(isSha)) return { server: shas[0], voiceprint: shas[1] };
  });
}

export async function readAppliedReleases(read, { voiceprint = true, laneAt, onlyLane, inspectedRun } = {}) {
  const state = {};
  const remaining = new Set(inspectedRunIds(inspectedRun));
  const wanted = onlyLane ? [onlyLane] : voiceprint ? ['server', 'voiceprint'] : ['server'];
  let previousId = Infinity;
  let attemptedCache = false;
  for (let page = 1; page <= 20; page++) {
    const deployments = await read(`/deployments?environment=test&per_page=50&page=${page}`);
    if (!Array.isArray(deployments) || deployments.length > 50) unknown();
    for (const deployment of deployments) {
      if (!positive(deployment.id) || deployment.id >= previousId) unknown();
      previousId = deployment.id;
      state.anchorId ??= deployment.id;
      const receipt = await readDeployment(deployment, read, laneAt, !onlyLane);
      if (!receipt) continue;
      if (receipt.uncertain) {
        if (!state[receipt.lane] && wanted.includes(receipt.lane)) {
          if (!receipt.terminal || (state.inspected && state.inspected.lane !== receipt.lane)
            || !remaining.delete(String(receipt.runId))) pending(receipt);
          // History is newest first. Only the latest inspected attempt can anchor a recovery plan.
          state.inspected ??= receipt;
        }
        continue;
      }
      state[receipt.lane] ??= receipt;
      if (receipt.other && !onlyLane) state[receipt.other.lane] ??= receipt.other;
      if (wanted.every(lane => state[lane])) {
        if (remaining.size) pending();
        if (!onlyLane) {
          for (const lane of wanted) {
            const applied = state[lane];
            if (applied.verified) continue;
            const marker = ['已验收部署', lane, applied.runId, applied.sha].join(' · ');
            applied.verified = Boolean(await recentEvidence(read, '核对已部署版本的公网入口', steps => steps.includes(marker)));
          }
        }
        return state;
      }
      if (!attemptedCache && !inspectedRun && !onlyLane) {
        attemptedCache = true;
        const checked = await checkedBaselines(read, state.anchorId);
        if (checked?.[receipt.lane] === receipt.sha) {
          for (const lane of wanted) {
            state[lane] ??= { lane, sha: checked[lane] };
            if (state[lane].sha !== checked[lane]) unknown();
            state[lane].verified = true;
          }
          return state;
        }
      }
    }
    if (deployments.length < 50) break;
  }
  unknown();
}

export async function verifyAppliedTarget(read, lane, sha, runId) {
  if (!isSha(sha) || !['server', 'voiceprint'].includes(lane) || !positive(Number(runId))) unknown();
  const state = await readAppliedReleases(read, { onlyLane: lane });
  if (state[lane].sha !== sha || state[lane].runId !== Number(runId)) throw Error('TEST_RELEASE_PUBLIC_TARGET_MOVED');
}

export async function verifyUnsubmittedRetry(read, runId, attempt) {
  if (!positive(Number(runId)) || !positive(Number(attempt)) || Number(attempt) > 100) unknown();
  for (let prior = Number(attempt) - 1; prior >= 1; prior--) {
    const batch = await read(`/actions/runs/${runId}/attempts/${prior}/jobs?per_page=100`);
    if (!Array.isArray(batch?.jobs) || !batch.jobs.length || batch.total_count !== batch.jobs.length || batch.jobs.length >= 100) unknown();
    for (const job of batch.jobs) {
      if (job.run_id !== Number(runId) || job.run_attempt !== prior) unknown();
      if (job.conclusion !== 'skipped' && !Array.isArray(job.steps)) unknown();
      if (job.steps?.some(step => step.name === '执行部署并核对测试 K8S 集群回执' && step.conclusion !== 'skipped')) pending();
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const env = process.env;
    const read = githubReader(env.GH_TOKEN);
    if (process.argv[2] === 'retry') await verifyUnsubmittedRetry(read, env.GITHUB_RUN_ID, env.GITHUB_RUN_ATTEMPT);
    else {
      await verifyAppliedTarget(read, env.APPLIED_LANE, env.APPLIED_SHA, env.APPLIED_RUN);
      if (env.OTHER_PUBLIC_SHA) await verifyAppliedTarget(read, env.OTHER_PUBLIC_LANE, env.OTHER_PUBLIC_SHA, env.OTHER_PUBLIC_RUN);
    }
  } catch (error) {
    console.error(/^TEST_RELEASE_[A-Z_]+$/.test(error?.message) ? error.message : 'TEST_RELEASE_ENVIRONMENT_STATE_UNVERIFIED');
    process.exitCode = 1;
  }
}
