import { execFileSync } from 'node:child_process';
import { appendFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { CI_PATH, REPOSITORY, githubReader, isSha, readReleaseEventContext } from './release-events.mjs';
import { readAppliedReleases, verifyAppliedTarget } from './test-release-history.mjs';

const releasePath = '.github/workflows/test-server-release.yml';
const validId = id => Number.isSafeInteger(id) && id > 0;
const local = repo => repo?.id === 1415659399 && repo.full_name === REPOSITORY;
function requireThat(ok, code) {
  if (!ok) throw new Error('PROMOTION_' + code);
}
function checkRun(run, path, event, branch, sha) {
  requireThat(local(run?.repository) && local(run.head_repository) && validId(run.id)
    && validId(run.run_attempt) && run.path === path && run.head_branch === branch
    && run.event === event && run.head_sha === sha && isSha(sha)
    && run.status === 'completed' && run.conclusion === 'success', 'RUN_NOT_VERIFIED');
}

async function jobs(read, run) {
  const page = await read(`/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`);
  requireThat(Array.isArray(page.jobs) && page.jobs.length > 0 && page.jobs.length === page.total_count
    && page.jobs.every(job => job.run_id === run.id && job.run_attempt === run.run_attempt
      && job.head_sha === run.head_sha && ['success', 'skipped'].includes(job.conclusion)), 'INCOMPLETE_JOBS');
  return page.jobs.filter(job => job.conclusion === 'success');
}

// A green wrapper can mean "no changes", "waiting for maintenance" or a different lane.
// Require both the active environment deployment and the matching public acceptance.
export async function releaseEvidence(read, applied, trigger) {
  const { sha, runId, services } = applied;
  requireThat(isSha(sha) && validId(runId) && services?.length > 0
    && services.every(s => ['api-server', 'admin', 'scheduler', 'worker', 'h5', 'web'].includes(s)), 'SERVER_RECEIPT');
  const run = await read('/actions/runs/' + runId);
  checkRun(run, releasePath, 'workflow_run', 'main', run.head_sha);
  requireThat(run.id === runId, 'RELEASE_ID');
  if (trigger) {
    checkRun(trigger, releasePath, 'workflow_run', 'main', run.head_sha);
    requireThat(trigger.id === run.id && trigger.run_attempt === run.run_attempt, 'RELEASE_ATTEMPT');
  }
  const releaseJobs = await jobs(read, run);
  const deployment = releaseJobs.find(job => job.name === '部署到测试 K8S 集群');
  const markers = deployment?.steps?.filter(step => step.conclusion === 'success' && step.name.startsWith('集群回执 · ')) ?? [];
  const digest = /^集群回执 · server · ([a-f0-9]{40}) · (sha256:[a-f0-9]{64})$/.exec(markers[0]?.name);
  requireThat(markers.length === 1 && digest?.[1] === sha, 'CLUSTER_RECEIPT');
  const proof = releaseJobs.find(job => job.name === '核对已部署版本的公网入口');
  const steps = proof?.steps?.filter(step => step.conclusion === 'success').map(step => step.name) ?? [];
  requireThat(steps.includes(`已验收部署 · server · ${runId} · ${sha}`)
    && steps.includes('发布成功 · ' + sha), 'PUBLIC_RECEIPT');
  const match = /^测试环境更新 · ([a-f0-9]{40}) · CI ([1-9][0-9]*)$/.exec(run.display_title);
  requireThat(match?.[1] === sha && validId(Number(match[2])), 'CI_LINK');
  const ci = await read('/actions/runs/' + match[2]);
  checkRun(ci, CI_PATH, 'push', 'test', sha);
  requireThat(ci.id === Number(match[2]) && Date.parse(ci.updated_at) <= Date.parse(run.created_at)
    && (await jobs(read, ci)).some(job => job.name === 'Server CI'), 'CI_NOT_VERIFIED');
  return { digest: digest[2], ci: ci.id, ciAttempt: ci.run_attempt, control: run.head_sha, attempt: run.run_attempt };
}

async function head(read, name) {
  const ref = await read('/git/ref/heads/' + name);
  requireThat(ref.ref === 'refs/heads/' + name && ref.object?.type === 'commit' && isSha(ref.object.sha), 'INVALID_REF');
  return ref.object.sha;
}

// Never check out test, load its scripts, run hooks or consume workflow artifacts.
function git(...args) {
  try {
    return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null', GIT_NO_REPLACE_OBJECTS: '1' },
    });
  } catch {
    throw new Error('PROMOTION_GIT_CONFLICT_OR_MISSING_HISTORY');
  }
}

const protectedPath = path => /^(?:\.github|\.agents|\.codex|deploy|infra)(?:\/|$)/.test(path)
  || /^(?:AGENTS\.md|\.gitattributes|\.gitmodules|src\/release\/plan\.ts)$/.test(path)
  || (path.startsWith('scripts/release/') && path !== 'scripts/release/plan.json' && !path.startsWith('scripts/release/changes/'));
const names = (git, from, to) => git('diff', '--name-only', '--no-renames', '-z', from, to, '--').split('\0').filter(Boolean);

// Only reuse file blobs already present on test. Never manufacture unreviewed
// resolutions for a file that changed independently on both branches.
export function candidateTree(main, test, run = git) {
  requireThat(isSha(main) && isSha(test), 'INVALID_COMMIT');
  if (run('merge-base', main, test).trim() === test) return null;
  const tree = run('merge-tree', '--write-tree', main, test).trim();
  requireThat(isSha(tree), 'INVALID_TREE');
  const different = names(run, test, tree);
  requireThat(different.every(path => protectedPath(path) || /^(docs|tests)\//.test(path)), 'RUNTIME_DRIFT');
  const entries = [];
  const diff = run('diff', '--raw', '--no-renames', '--no-abbrev', '-z', main, tree, '--').split('\0');
  for (let i = 0; i < diff.length - 1; i += 2) {
    const path = diff[i + 1];
    const [, mode, , hash, status] = diff[i].split(' ');
    requireThat(path && !path.includes('\uFFFD') && !protectedPath(path) && !different.includes(path), 'CONTROL_OR_OVERLAP');
    requireThat(['A', 'M', 'D'].includes(status) && isSha(hash)
      && ['100644', '100755'].includes(status === 'D' ? diff[i].slice(1, 7) : mode), 'UNSUPPORTED_FILE');
    entries.push({ path, mode: status === 'D' ? diff[i].slice(1, 7) : mode, type: 'blob', sha: status === 'D' ? null : hash });
  }
  if (!entries.length) return null;
  return { tree, entries, baseTree: run('rev-parse', main + '^{tree}').trim() };
}

export async function preparePromotion(context, read, build = candidateTree) {
  const manual = context.eventName === 'workflow_dispatch';
  requireThat(context.repository === REPOSITORY && context.ref === 'refs/heads/main' && isSha(context.controlSha)
    && (manual || (context.eventName === 'workflow_run' && validId(context.trigger?.id))), 'CONTEXT');
  const [main, test] = await Promise.all([head(read, 'main'), head(read, 'test')]);
  if (context.controlSha !== main) return { status: 'main-moved' };
  const { server } = await readAppliedReleases(read, { onlyLane: 'server' });
  if (server.sha !== test || (!manual && server.runId !== context.trigger.id)) return { status: 'no-current-deployment' };
  const proof = await releaseEvidence(read, server, context.trigger);
  const candidate = build(main, test);
  const facts = { main, test, runId: server.runId, services: server.services, ...proof };
  if (!candidate) return { ...facts, status: 'already-synced' };
  if (proof.control !== main) return { ...facts, status: 'release-control-moved' };
  const branch = `promotion/server-${test.slice(0, 12)}-${main.slice(0, 12)}`;
  const prs = await read(`/pulls?state=all&base=main&head=kyriswu:${branch}&per_page=1`);
  requireThat(Array.isArray(prs), 'PR_LOOKUP');
  if (prs.length) {
    requireThat(validId(prs[0].number), 'PR_LOOKUP');
    return { ...facts, status: prs[0].state === 'open' ? 'existing-pr' : 'closed-pr', number: prs[0].number };
  }
  return { ...facts, status: 'ready', branch, candidate };
}

function proposal(plan) {
  const { test, main, branch, services, ci, runId, ciAttempt, attempt } = plan;
  const url = 'https://github.com/' + REPOSITORY;
  return {
    head: branch, base: 'main', maintainer_can_modify: false,
    title: '同步已验收的 test ' + test.slice(0, 12) + ' 到 main',
    body: [
      '## 功能与主要改动',
      `[累计变更](${url}/compare/${main}...${test})。固定 test ${test}，基于 main ${main}。`,
      '## 冲突处理',
      '无。保留主线发布控制文件。',
      '## 上线清单',
      `本次测试更新 ${services.join('、')}。[对应清单和恢复步骤](${url}/blob/${test}/scripts/release/plan.json)。`,
      '合并只生成主线候选。请按完整差异复核迁移、配置、依赖、兼容性和跨版本累计影响。无生产操作。',
      '## 验证与边界',
      `[test CI](${url}/actions/runs/${ci}/attempts/${ciAttempt}) · [部署与公网验收](${url}/actions/runs/${runId}/attempts/${attempt})`,
      '请确认该版本仍为目标版本，等本 PR 的 Server CI 通过后，由 owner 手动合并。',
    ].join('\n\n'),
  };
}

export async function propose(context, plan, read, post) {
  const { branch, main, test, candidate, runId } = plan;
  requireThat(context.eventName === 'workflow_run' && context.trigger?.id === runId && context.controlSha === main
    && plan.status === 'ready' && isSha(main) && isSha(test)
    && branch === `promotion/server-${test.slice(0, 12)}-${main.slice(0, 12)}`, 'PROPOSAL_ONLY');
  const current = async () => {
    await verifyAppliedTarget(read, 'server', test, runId);
    const proof = await releaseEvidence(read, { sha: test, runId, services: plan.services }, context.trigger);
    requireThat(proof.ci === plan.ci && proof.ciAttempt === plan.ciAttempt
      && proof.digest === plan.digest && proof.control === main && proof.attempt === plan.attempt, 'EVIDENCE_MOVED');
    requireThat(await head(read, 'test') === test && await head(read, 'main') === main, 'REF_MOVED');
  };
  // Create only a new proposal ref. A retry may reuse a matching orphaned ref
  // left by a timeout, but cannot edit a branch, reopen a PR, approve or merge.
  const refs = await read('/git/matching-refs/heads/' + branch);
  requireThat(Array.isArray(refs), 'BRANCH_LOOKUP');
  const existing = refs.find(ref => ref.ref === 'refs/heads/' + branch);
  let sha;
  if (existing) {
    sha = existing.object.sha;
    requireThat(isSha(sha), 'BRANCH_LOOKUP');
    const commit = await read('/git/commits/' + sha);
    requireThat(commit.tree?.sha === candidate.tree && commit.parents?.length === 2
      && commit.parents[0].sha === main && commit.parents[1].sha === test, 'BRANCH_COLLISION');
  } else {
    const tree = await post('/git/trees', { base_tree: candidate.baseTree, tree: candidate.entries });
    requireThat(tree.sha === candidate.tree, 'TREE_MISMATCH');
    const commit = await post('/git/commits', {
      message: '同步已验收的 test ' + test + ' 到主线候选', tree: tree.sha, parents: [main, test],
    });
    requireThat(isSha(commit.sha), 'COMMIT');
    sha = commit.sha;
    await current();
    await post('/git/refs', { ref: 'refs/heads/' + branch, sha });
  }
  await current();
  requireThat(await head(read, branch) === sha, 'BRANCH_MOVED');
  const pr = await post('/pulls', proposal(plan));
  requireThat(validId(pr.number) && pr.head?.sha === sha && pr.base?.sha === main, 'CHECK_CREATED_PR');
  return { status: 'created', number: pr.number, test, main };
}

function appWriter(token) {
  requireThat(token && !/[\r\n]/.test(token), 'APP_CREDENTIAL');
  return async (path, data) => {
    requireThat(['/git/trees', '/git/commits', '/git/refs', '/pulls'].includes(path), 'UNEXPECTED_WRITE');
    const response = await fetch('https://api.github.com/repos/' + REPOSITORY + path, {
      method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify(data), redirect: 'error', signal: AbortSignal.timeout(20000),
    });
    requireThat(response.status === 201, 'APP_WRITE_' + response.status);
    return response.json();
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const context = await readReleaseEventContext();
    const read = githubReader(process.env.GH_TOKEN);
    let result = await preparePromotion(context, read);
    if (process.argv[2] === '--propose' && result.status === 'ready') {
      requireThat(process.env.SERVER_PROMOTION_ENABLED === 'true', 'DISABLED');
      result = await propose(context, result, read, appWriter(process.env.PROMOTION_TOKEN));
    }
    const summary = JSON.stringify({ ...result, candidate: undefined });
    console.log(summary);
    if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, 'ready=' + (result.status === 'ready') + '\n');
    if (process.env.GITHUB_STEP_SUMMARY) {
      const link = result.number ? `[PR #${result.number}](https://github.com/${REPOSITORY}/pull/${result.number})` : '';
      await appendFile(process.env.GITHUB_STEP_SUMMARY,
        '### test → main ' + link + '\n\n    ' + summary + '\n\n仅 owner 手动合并。未执行生产部署。\n');
    }
  } catch (error) {
    console.error('::error::' + (/^PROMOTION_[A-Z0-9_]+$/.test(error.message) ? error.message : 'PROMOTION_NOT_VERIFIED'));
    process.exitCode = 1;
  }
}
