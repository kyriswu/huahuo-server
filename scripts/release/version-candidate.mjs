import { execFileSync, spawnSync } from 'node:child_process';
import { isSha, REPOSITORY } from './release-events.mjs';

const planPath = 'scripts/release/plan.json';
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
export function check(condition, code) {
  if (!condition) throw new Error(code);
}
const env = () => ({
  PATH: process.env.PATH,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_NO_REPLACE_OBJECTS: '1',
});
function git(...args) {
  return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    env: env(),
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trimEnd();
}
const paths = (a, b) =>
  git('diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-only', '-z', a, b, '--')
    .split('\0')
    .filter(Boolean);
const parents = (a) => git('show', '-s', '--format=%P', a).split(' ').filter(Boolean);
const ancestor = (a, b) => git('merge-base', a, b) === a;
const sameRepo = (repo) => repo?.id === 1415659399 && repo.full_name === REPOSITORY;
const positive = (n) => Number.isSafeInteger(n) && n > 0;
export function validVersion(v) {
  check(
    v &&
      uuid.test(v.id) &&
      positive(v.revision) &&
      ['release', 'hotfix'].includes(v.kind) &&
      ['testing', 'accepted'].includes(v.state) &&
      [v.main, v.head].every(isSha) &&
      typeof v.ref === 'string' &&
      v.ref.length <= 160 &&
      !/^(?:main$|test$|HEAD$|@?$|refs\/|promotion\/|send-test\/|gh-readonly-queue\/|-)/.test(v.ref) &&
      spawnSync('git', ['check-ref-format', 'refs/heads/' + v.ref], { env: env() }).status === 0 &&
      Array.isArray(v.prs) &&
      v.prs.length > 0 &&
      v.prs.length <= 64 &&
      v.prs.every((n) => n === null || positive(n)),
    'VERSION_INVALID',
  );
  return v;
}
export async function branchHead(read, ref) {
  const row = await read('/git/ref/heads/' + ref.split('/').map(encodeURIComponent).join('/'));
  check(row.ref === 'refs/heads/' + ref && row.object?.type === 'commit' && isSha(row.object.sha), 'VERSION_REF');
  return row.object.sha;
}
async function verifyVersionRules(read, v) {
  if (v.kind === 'hotfix' && v.prs.length === 1 && v.prs[0] === null) return;
  const rules = await read('/rules/branches/' + encodeURIComponent(v.ref));
  check(
    Array.isArray(rules) &&
      rules.some((r) => r.type === 'pull_request') &&
      rules.some((r) => r.type === 'non_fast_forward') &&
      rules.some(
        (r) =>
          r.type === 'required_status_checks' &&
          r.parameters?.strict_required_status_checks_policy &&
          r.parameters.required_status_checks?.some(
            (c) => c.context === 'Server CI' && (c.integration_id == null || c.integration_id === 15368),
          ),
      ),
    'VERSION_BRANCH_RULES',
  );
}
export async function verifySource(read, v) {
  validVersion(v);
  const [main, head, test] = await Promise.all(['main', v.ref, 'test'].map((ref) => branchHead(read, ref)));
  check(main === v.main && head === v.head && head !== main && ancestor(main, head), 'VERSION_MOVED');
  await verifyVersionRules(read, v);
  // A new name cannot turn test's integration merges into a release branch.
  const testCommits = git('rev-list', '--first-parent', test, '^' + main)
    .split('\n')
    .filter(Boolean);
  const sourceCommits = new Set(git('rev-list', head, '^' + main).split('\n'));
  check(!testCommits.some((sha) => sourceCommits.has(sha)), 'VERSION_TEST_HISTORY');
  const changed = paths(main, head);
  const controlled = (p) =>
    /^(?:\.github|\.agents|\.codex|deploy|infra)(?:\/|$)/.test(p) ||
    /^(?:AGENTS\.md|\.gitmodules|\.gitattributes|src\/release\/plan\.ts)$/.test(p) ||
    (p.startsWith('scripts/release/') && p !== planPath && !p.startsWith('scripts/release/changes/'));
  check(changed.includes(planPath) && !changed.some(controlled), 'VERSION_SCOPE_OR_PLAN');
  return { main, head, test };
}

// Trace each contribution to the declared PR on the registered branch. A fast-forward/rebase
// without an unambiguous merged PR boundary needs an explicit merge commit before delivery.
export async function verifyTasks(read, v) {
  const directHotfix = v.kind === 'hotfix' && v.prs.length === 1 && v.prs[0] === null;
  if (directHotfix) {
    for (const commit of git('rev-list', '--first-parent', '--merges', v.head, '^' + v.main)
      .split('\n')
      .filter(Boolean))
      check(isMainSync(commit, v.main), 'VERSION_UNASSIGNED_COMMIT');
    return;
  }
  check(v.prs.every(positive) && new Set(v.prs).size === v.prs.length, 'VERSION_TASKS_INCOMPLETE');
  const merges = new Set();
  for (const number of v.prs) {
    const pr = await read('/pulls/' + number);
    check(
      pr.number === number &&
        pr.merged === true &&
        pr.base?.ref === v.ref &&
        sameRepo(pr.base.repo) &&
        sameRepo(pr.head?.repo) &&
        isSha(pr.merge_commit_sha) &&
        isSha(pr.head.sha) &&
        !['main', 'test'].includes(pr.head.ref),
      'VERSION_TASK_PR',
    );
    check(!merges.has(pr.merge_commit_sha), 'VERSION_DUPLICATE_PR');
    merges.add(pr.merge_commit_sha);
  }
  for (const commit of git('rev-list', '--first-parent', v.head, '^' + v.main)
    .split('\n')
    .filter(Boolean)) {
    if (merges.delete(commit)) continue;
    const ps = parents(commit);
    // A clean merge of updated main can be verified independently of commit messages.
    if (ps.length === 2 && isMainSync(commit, v.main)) continue;
    check(
      (ps.length === 1 || ps.length === 2) &&
        paths(ps[0], commit).every((p) => p === planPath || p.startsWith('scripts/release/changes/')),
      'VERSION_UNASSIGNED_COMMIT',
    );
  }
  check(!merges.size, 'VERSION_TASK_NOT_IN_SOURCE');
}

function isMainSync(commit, main) {
  const ps = parents(commit);
  if (ps.length !== 2 || !ancestor(ps[1], main)) return false;
  const expected = mergeTree(ps[0], ps[1]);
  return paths(expected.tree, commit).every((p) => p === planPath);
}
function mergeTree(base, source) {
  const r = spawnSync(
    'git',
    ['-c', 'core.hooksPath=/dev/null', 'merge-tree', '--write-tree', '--name-only', '-z', base, source],
    { env: env(), encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
  );
  const [tree, ...rest] = (r.stdout || '').split('\0');
  check([0, 1].includes(r.status) && isSha(tree), 'VERSION_MERGE_UNAVAILABLE');
  if (r.status === 1) check(rest[0] === planPath && rest[1] === '', 'VERSION_BUSINESS_CONFLICT');
  return { tree, conflicted: r.status === 1 };
}
export function findOrBuildTree(test, head, applied) {
  check([test, head, applied].every(isSha) && ancestor(applied, test), 'VERSION_TEST_BASE');
  const { tree, conflicted } = mergeTree(test, head);
  const plan = JSON.parse(git('show', head + ':' + planPath));
  const content = git('cat-file', 'blob', head + ':' + planPath) + '\n';
  // The release controller reviews the cumulative range again before any ACK write.
  // Do not reuse a plan across unapplied business changes or an uncertain environment.
  if (applied !== test)
    check(
      paths(applied, test).every((p) => p.startsWith('docs/') || p.startsWith('tests/') || p.endsWith('.md')),
      'VERSION_REVIEW_PENDING_TEST_CHANGES',
    );
  const candidatePlan =
    plan.baseRevision === applied ? content : JSON.stringify({ ...plan, baseRevision: applied }, null, 2) + '\n';
  const direct = !conflicted && ancestor(test, head) && plan.baseRevision === applied;
  return { tree, candidatePlan, direct };
}
export function deliveryEntries(test, tree, candidatePlan) {
  const changed = paths(test, tree).filter((p) => p !== planPath);
  const entries = changed.map((path) => {
    const file = git('--literal-pathspecs', 'ls-tree', '-z', tree, '--', path);
    if (!file) return { path, mode: '100644', type: 'blob', sha: null };
    const match = /^(100644|100755) blob ([0-9a-f]{40})\t/u.exec(file);
    check(match, 'VERSION_UNSUPPORTED_FILE');
    return { path, mode: match[1], type: 'blob', sha: match[2] };
  });
  entries.push({ path: planPath, mode: '100644', type: 'blob', content: candidatePlan });
  return { base_tree: git('rev-parse', test + '^{tree}'), tree: entries };
}
export async function verifyTestPR(read, v) {
  check(positive(v.testPR) && isSha(v.test), 'VERSION_TEST_RECORD');
  const pr = await read('/pulls/' + v.testPR);
  const ps = parents(v.test);
  check(
    pr.number === v.testPR &&
      pr.merged === true &&
      pr.merge_commit_sha === v.test &&
      pr.base?.ref === 'test' &&
      sameRepo(pr.base.repo) &&
      sameRepo(pr.head?.repo) &&
      ps.length === 2 &&
      pr.head.sha === ps[1] &&
      ancestor(v.head, ps[1]),
    'VERSION_TEST_PR',
  );
  // Commit(s) used to deliver a tested candidate may change its deployment plan. Verify the
  // complete union tree against both originals, including manual test PRs and rename sources.
  const expected = mergeTree(ps[0], v.head);
  check(
    paths(expected.tree, v.test).every((p) => p === planPath),
    'VERSION_DELIVERY_DRIFT',
  );
  if (ps[1] !== v.head) check(!ancestor(v.head, ps[0]), 'VERSION_UNRELATED_DELIVERY');
  return pr;
}
export async function existingDelivery(read, v, test) {
  if (!ancestor(v.head, test)) return;
  const rows = await read('/commits/' + test + '/pulls?per_page=100');
  check(Array.isArray(rows), 'VERSION_TEST_PR');
  const candidates = rows.filter((pr) => pr.base?.ref === 'test' && pr.merge_commit_sha === test);
  check(candidates.length === 1, 'VERSION_ALREADY_ON_TEST');
  return verifyTestPR(read, { ...v, test, testPR: candidates[0].number });
}
export const deliveryBranch = (v, test) => 'send-test/' + v.id + '/' + v.head.slice(0, 12) + '-' + test.slice(0, 12);
