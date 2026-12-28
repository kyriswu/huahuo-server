import { execFileSync } from 'node:child_process';
import { appendFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import {
  branchHead,
  check,
  deliveryBranch,
  deliveryEntries,
  existingDelivery,
  findOrBuildTree,
  validVersion,
  verifySource,
  verifyTasks,
  verifyTestPR,
} from './version-candidate.mjs';
import { githubReader, isSha, REPOSITORY } from './release-events.mjs';
import { readAppliedReleases } from './test-release-history.mjs';
import { releaseEvidence } from './promote-test.mjs';

const harness = 'https://harness.hzkeyouxiang.cn/api/harness/v1/promotions/automation';
const gitAPI = 'https://api.github.com/repos/' + REPOSITORY;
async function harnessCall(body) {
  const identityURL = new URL(process.env.ACTIONS_ID_TOKEN_REQUEST_URL);
  identityURL.searchParams.set('audience', 'huahuo-harness/server-versions');
  const opts = { redirect: 'error', signal: AbortSignal.timeout(20_000) };
  const jwt = await fetch(identityURL, {
    ...opts,
    headers: { authorization: 'Bearer ' + process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN },
  });
  check(jwt.ok, 'VERSION_IDENTITY');
  const { value } = await jwt.json();
  check(typeof value === 'string' && value.length > 100, 'VERSION_IDENTITY');
  const response = await fetch(harness, {
    ...opts,
    method: body ? 'POST' : 'GET',
    headers: { authorization: 'Bearer ' + value, ...(body && { 'content-type': 'application/json' }) },
    body: body && JSON.stringify(body),
  });
  check(response.ok, 'VERSION_HARNESS_' + response.status);
  return response.json();
}
export async function existingPR(read, branch, base, head) {
  const rows = await read(
    '/pulls?base=' + base + '&head=' + encodeURIComponent('kyriswu:' + branch) + '&state=all&per_page=100',
  );
  check(Array.isArray(rows), 'VERSION_PR_LOOKUP');
  const current = rows.find((p) => p.state === 'open') ?? rows.find((p) => p.head?.sha === head);
  if (!current) return;
  check(
    current.head?.ref === branch &&
      current.head?.repo?.full_name === REPOSITORY &&
      current.base?.ref === base &&
      current.base?.repo?.full_name === REPOSITORY &&
      current.head.sha === head &&
      current.state === 'open' &&
      Number.isSafeInteger(current.number) &&
      current.number > 0,
    'VERSION_PR_CLOSED_OR_MOVED',
  );
  return current;
}
async function appPost(path, body) {
  check(['/git/trees', '/git/commits', '/git/refs', '/pulls'].includes(path), 'VERSION_WRITE_PATH');
  const response = await fetch(gitAPI + path, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(20_000),
    headers: { authorization: 'Bearer ' + process.env.PROMOTION_TOKEN, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  check(response.ok, 'VERSION_GITHUB_WRITE_' + response.status);
  return response.json();
}
async function enableTestMerge(pr) {
  check(
    pr.base?.ref === 'test' &&
      pr.base?.repo?.full_name === REPOSITORY &&
      isSha(pr.head?.sha) &&
      typeof pr.node_id === 'string',
    'VERSION_TEST_PR',
  );
  if (pr.auto_merge) return;
  const r = await fetch('https://api.github.com/graphql', {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(20_000),
    headers: { authorization: 'Bearer ' + process.env.PROMOTION_TOKEN, 'content-type': 'application/json' },
    body: JSON.stringify({
      query:
        'mutation($input:EnablePullRequestAutoMergeInput!){enablePullRequestAutoMerge(input:$input){pullRequest{number}}}',
      variables: { input: { pullRequestId: pr.node_id, expectedHeadOid: pr.head.sha, mergeMethod: 'MERGE' } },
    }),
  });
  const result = await r.json();
  // GitHub can finish the PR or require a reviewer between creation and this request.
  if (!r.ok || result.data?.enablePullRequestAutoMerge?.pullRequest?.number !== pr.number)
    console.log('请在测试 PR 核对原生自动合并和必需检查。');
}
export async function sendVersion(v, read, post, current, applied = readAppliedReleases) {
  const { test } = await verifySource(read, v);
  const delivered = await existingDelivery(read, v, test);
  if (delivered) return delivered;
  // The deployment job records the image. The separate public check confirms the applied SHA.
  // onlyLane is for identifying the current target before that check runs.
  const state = await applied(read, { voiceprint: false });
  check(state.server.verified && !state.server.uncertain, 'VERSION_TEST_ENVIRONMENT');
  const { direct, tree, candidatePlan } = findOrBuildTree(test, v.head, state.server.sha);
  let branch = v.ref,
    head = v.head;
  if (!direct) {
    branch = deliveryBranch(v, test);
    const entries = deliveryEntries(test, tree, candidatePlan);
    const newTree = await post('/git/trees', entries);
    check(isSha(newTree.sha), 'VERSION_TREE');
    const refs = await read('/git/matching-refs/heads/' + branch);
    check(Array.isArray(refs), 'VERSION_BRIDGE_LOOKUP');
    const prior = refs.find((r) => r.ref === 'refs/heads/' + branch);
    if (prior) {
      head = prior.object?.sha;
      check(isSha(head), 'VERSION_BRIDGE_REF');
      const commit = await read('/git/commits/' + head);
      check(
        commit.sha === head &&
          commit.tree?.sha === newTree.sha &&
          commit.parents?.length === 2 &&
          commit.parents[0].sha === test &&
          commit.parents[1].sha === v.head,
        'VERSION_BRIDGE_CHANGED',
      );
    } else {
      const commit = await post('/git/commits', {
        message: 'Prepare reviewed test delivery ' + v.id,
        tree: newTree.sha,
        parents: [test, v.head],
      });
      head = commit.sha;
      check(isSha(head), 'VERSION_BRIDGE_COMMIT');
      await current();
      await post('/git/refs', { ref: 'refs/heads/' + branch, sha: head });
    }
  }
  await current();
  check((await branchHead(read, 'test')) === test && (await branchHead(read, branch)) === head, 'VERSION_MOVED');
  const prior = await existingPR(read, branch, 'test', head);
  const pr =
    prior ||
    (await post('/pulls', {
      head: branch,
      base: 'test',
      title: '送测 ' + v.ref,
      maintainer_can_modify: false,
      body: '原分支 `' + v.ref + '`，冻结提交 `' + v.head + '`。测试清单基准 `' + state.server.sha + '`。',
    }));
  check(pr.head?.sha === head && pr.base?.sha === test && pr.base.ref === 'test', 'VERSION_TEST_PR');
  return pr;
}
async function accepted(v, read, evidence = releaseEvidence) {
  check(
    Number.isSafeInteger(v.releaseRun) &&
      v.releaseRun > 0 &&
      Number.isSafeInteger(v.releaseAttempt) &&
      v.releaseAttempt > 0,
    'VERSION_TEST_RECORD',
  );
  await verifyTasks(read, v);
  await verifyTestPR(read, v);
  const plan = JSON.parse(execFileSync('git', ['show', v.test + ':scripts/release/plan.json'], { encoding: 'utf8' }));
  const proof = await evidence(read, { sha: v.test, runId: v.releaseRun, services: plan.services });
  check(
    proof.control === v.main && proof.attempt === v.releaseAttempt && proof.digest === v.digest,
    'VERSION_ACCEPTANCE_MOVED',
  );
  return proof;
}
export async function proposeVersion(v, read, post, current, evidence = releaseEvidence) {
  await verifySource(read, v);
  const proof = await accepted(v, read, evidence);
  await current();
  const prior = await existingPR(read, v.ref, 'main', v.head);
  const root = 'https://github.com/' + REPOSITORY;
  const pr =
    prior ??
    (await post('/pulls', {
      head: v.ref,
      base: 'main',
      maintainer_can_modify: false,
      title: '发布 ' + v.ref,
      body: [
        '原分支 `' + v.ref + '`，冻结提交 `' + v.head + '`，主线基准 `' + v.main + '`。',
        '[本期差异](' +
          root +
          '/compare/' +
          v.main +
          '...' +
          v.head +
          ') · [发布清单](' +
          root +
          '/blob/' +
          v.head +
          '/scripts/release/plan.json)',
        '[送测 PR](' +
          root +
          '/pull/' +
          v.testPR +
          ') · [测试验收](' +
          root +
          '/actions/runs/' +
          v.releaseRun +
          '/attempts/' +
          proof.attempt +
          ')',
        '原提交通过独立 CI 后提交本提案。请在 Harness 核对本 PR 的主线 CI 后由本人确认合并。',
      ].join('\n\n'),
    }));
  check(
    pr.base?.ref === 'main' &&
      pr.base.sha === v.main &&
      pr.head?.ref === v.ref &&
      pr.head.sha === v.head &&
      !pr.auto_merge,
    'VERSION_PR_CHANGED',
  );
  return pr;
}
async function main(action) {
  const env = process.env;
  check(
    env.GITHUB_REPOSITORY === REPOSITORY && env.GITHUB_REF === 'refs/heads/main' && isSha(env.GITHUB_SHA),
    'VERSION_CONTEXT',
  );
  const read = githubReader(env.GH_TOKEN);
  const queue = async () => {
    const { versions } = await harnessCall();
    check(Array.isArray(versions), 'VERSION_QUEUE');
    return versions.map(validVersion).filter((v) => v.main === env.GITHUB_SHA);
  };
  if (action === 'scan') {
    const versions = await queue();
    if (env.INPUT_VERSION)
      check(
        versions.some((v) => v.id === env.INPUT_VERSION),
        'VERSION_NOT_QUEUED',
      );
    const items = versions
      .filter((v) => !env.INPUT_VERSION || v.id === env.INPUT_VERSION)
      .map(({ id, revision, state, head }) => ({ id, revision, state, head }));
    check(items.length <= 256, 'VERSION_QUEUE_LIMIT');
    await appendFile(env.GITHUB_OUTPUT, 'items=' + JSON.stringify(items) + '\ncount=' + items.length + '\n');
    await appendFile(env.GITHUB_STEP_SUMMARY, '待处理版本 ' + items.length + '\n');
    return;
  }
  const current = async () => {
    const v = (await queue()).find(
      (v) =>
        v.id === env.VERSION_ID &&
        v.revision === Number(env.VERSION_REVISION) &&
        v.head === env.VERSION_SHA &&
        v.state === env.VERSION_STATE,
    );
    check(v, 'VERSION_RECORD_MOVED');
    await verifySource(read, v);
    return v;
  };
  const v = await current();
  if (action === 'verify') {
    if (v.state === 'accepted') await accepted(v, read);
    return;
  }
  check(env.VERSION_AUTOMATION === 'true' && env.PROMOTION_TOKEN, 'VERSION_WRITES_DISABLED');
  const send = action === 'send' && v.state === 'testing';
  check(send || (action === 'propose' && v.state === 'accepted'), 'VERSION_OPERATION');
  const pr = send ? await sendVersion(v, read, appPost, current) : await proposeVersion(v, read, appPost, current);
  await current();
  await harnessCall({
    id: v.id,
    revision: v.revision,
    head: v.head,
    main: v.main,
    number: pr.number,
    stage: send ? 'sent' : 'proposed',
    test: v.test,
    releaseRun: v.releaseRun,
    releaseAttempt: v.releaseAttempt,
    digest: v.digest,
  });
  if (send && !pr.merged) await enableTestMerge(pr);
  await appendFile(env.GITHUB_STEP_SUMMARY, `[PR #${pr.number}](https://github.com/${REPOSITORY}/pull/${pr.number})\n`);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main(process.argv[2]);
  } catch (e) {
    console.error(
      '::error::' +
        (/^(?:VERSION|PROMOTION|TEST_RELEASE|RELEASE)_[A-Z0-9_]+$/.test(e.message)
          ? e.message
          : 'VERSION_OPERATION_FAILED'),
    );
    if (e.message === 'VERSION_BRANCH_RULES')
      console.error('请在仓库设置的 server-version-branches 规则中加入登记的原分支。versions/ 下的分支自动匹配。');
    process.exitCode = 1;
  }
}
