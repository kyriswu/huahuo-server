import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const planPath = 'scripts/release/plan.json';
const releaseTests = new Map([
  ['build-and-push.sh', 'test_build_and_push.py'],
  ['release-h5.py', 'test_h5_release.py'],
  ['release-state.py', 'test_release_state.py'],
  ['verify-candidate.py', 'test_verify_candidate.py'],
  // Keep former Manticore paths for classification of renames and deletions.
  ...[
    'README.md', 'admin-sql.sh', 'bootstrap-auth.sh', 'image.lock',
    'manticore.conf', 'release-from-node01.sh', 'release-test.py',
    'resources.yaml', 'statefulset.yaml', 'storage.yaml', 'verify.sh',
    'render.py', 'base/admin-sql.sh', 'base/bootstrap-auth.sh',
    'base/kustomization.yaml', 'base/resources.yaml', 'base/statefulset.yaml',
    'environments/test/image.lock', 'environments/test/kustomization.yaml',
    'environments/test/manticore.conf', 'environments/test/network-policy.yaml',
    'environments/test/statefulset.patch.yaml', 'environments/test/storage.yaml',
    'environments/production/image.lock', 'environments/production/kustomization.yaml',
    'environments/production/manticore.conf', 'environments/production/network-policy.yaml',
    'environments/production/services.patch.yaml', 'environments/production/statefulset.patch.yaml',
  ].map(file => [`manticore/${file}`, 'test_manticore_release.py']),
]);

function docsOnly(path) {
  return path.startsWith('docs/') && path.endsWith('.md');
}

function hasReleaseTest(path, exists) {
  if (!path.startsWith('deploy/k8s/')) return false;
  const file = path.slice('deploy/k8s/'.length);
  const test = releaseTests.get(file) ?? (Array.from(releaseTests.values()).includes(file) ? file : undefined);
  return test !== undefined && exists(`deploy/k8s/${test}`);
}

export function ciScope(paths, exists = existsSync, backfillReference = null) {
  if (!paths?.length || paths.includes(backfillReference)) return 'full';
  if (paths.every(docsOnly)) return 'docs';
  if (paths.every(path => docsOnly(path) || hasReleaseTest(path, exists))) return 'release';
  return 'full';
}

export function h5LayoutRequired(paths, packageChanged = () => true) {
  if (!paths?.length) return true;
  return paths.some(path => (/^(?:h5-ui\/src\/graph|shared-ui\/asset-graph)\//.test(path) && !/\.(?:css|md)$/.test(path))
    || path === 'h5-ui/tests/layout-scale.test.mjs'
    || ['pnpm-lock.yaml', 'pnpm-workspace.yaml', '.npmrc', 'h5-ui/package.json'].includes(path)
    || /^(?:h5-ui\/)?(?:vite|vitest)\.config\.[^/]+$/.test(path)
    || (path === 'package.json' && packageChanged()));
}

export function h5LayoutPackageChanged(previous, candidate) {
  if (!previous || !candidate) return true;
  const omitTestCommand = ({ scripts, ...rest }) => ({ ...rest, scripts: { ...scripts, test: undefined } });
  return !isDeepStrictEqual(omitTestCommand(previous), omitTestCommand(candidate));
}

function packageAffectsH5Layout(base) {
  try {
    const previous = JSON.parse(execFileSync('git', ['show', `${base}:package.json`], { encoding: 'utf8' }));
    const candidate = JSON.parse(readFileSync('package.json', 'utf8'));
    return h5LayoutPackageChanged(previous, candidate);
  } catch {
    return true;
  }
}

export function reviewTestChanges(paths) {
  const application = paths.some(path => (/^(?:admin-ui|h5-ui|web-ui|shared-ui|migrations)\//.test(path)
      && !/^h5-ui\/tests\/[^/]+\.test\.mjs$/.test(path))
    || (path.startsWith('src/') && path !== 'src/release/plan.ts')
    || (path.startsWith('services/') && !path.startsWith('services/voiceprint/'))
    || /^\.env(?:\.[^/]+)?\.example$/.test(path)
    || ['.dockerignore', 'compose.yaml', 'Dockerfile', 'package.json', 'pnpm-lock.yaml',
      'scripts/healthcheck.mjs', 'scripts/clean-build.mjs', 'scripts/rag-consistency.mjs'].includes(path)
    || path.startsWith('scripts/release/changes/'));
  if (application && !paths.includes(planPath)) {
    throw new Error('业务改动须更新 scripts/release/plan.json。');
  }
}

function previousPush(base) {
  const workflow = 'repos/' + process.env.GITHUB_REPOSITORY + '/actions/workflows/release-smoke-check.yml/runs';
  return execFileSync('gh', ['api', '--method', 'GET', workflow, '-f', 'branch=' + process.env.GITHUB_REF_NAME,
    '-f', 'head_sha=' + base, '-f', 'event=push', '-F', 'per_page=1',
    '--jq', '.workflow_runs[0] | select(.status=="completed") | .conclusion'],
  { encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

// Selective checks can also be skipped inside a full run. Its push base needs
// the same evidence as a documentation-only run before using any path filter.
export function checkedComparisonBase(base, event, readPrevious = previousPush) {
  if (!/^[a-f0-9]{40}$/.test(base ?? '')) return;
  if (event !== 'push') return base;
  try { if (readPrevious(base) === 'success') return base; }
  catch { /* An unavailable or expired run requires all checks. */ }
}

function changedPaths(base) {
  if (!/^[a-f0-9]{40}$/.test(base ?? '')) return;
  try {
    const options = { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] };
    execFileSync('git', ['merge-base', '--is-ancestor', base, 'HEAD'], options);
    return execFileSync('git', ['diff', '--no-ext-diff', '--no-renames', '--name-only', '-z', base, 'HEAD', '--'], options)
      .split('\0').filter(Boolean);
  } catch {
    // An unavailable comparison base always requires the full suite.
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const paths = changedPaths(process.env.CI_DIFF_BASE);
    const branch = process.env.CI_TARGET_BRANCH;
    const plan = JSON.parse(readFileSync(planPath, 'utf8'));
    if (paths && (branch === 'main' || branch === 'test')) {
      reviewTestChanges(paths);
      if (branch === 'main' && paths.includes(planPath)) {
        const { checkMainPlans } = await import('../../scripts/release/test-release-trigger.mjs');
        checkMainPlans(plan);
      }
    }
    const base = paths && checkedComparisonBase(process.env.CI_DIFF_BASE, process.env.GITHUB_EVENT_NAME);
    const selected = base ? paths : undefined;
    const mode = ciScope(selected, existsSync, plan.backfill?.reference);
    appendFileSync(process.env.GITHUB_OUTPUT, `mode=${mode}\ndiff_base=${base ?? ''}\n`);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `Server CI scope: ${mode}\n`);
    const tree = execFileSync('git', ['rev-parse', 'HEAD^{tree}'], { encoding: 'utf8' }).trim();
    const h5Layout = h5LayoutRequired(selected, () => packageAffectsH5Layout(base));
    appendFileSync(process.env.GITHUB_OUTPUT, `tree=${tree}\nh5_layout=${h5Layout}\n`);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `H5 full-capacity layout: ${h5Layout}\n`);
  } catch (error) {
    console.error(`::error::${error.message} ${error.detail ?? ''}`);
    process.exitCode = 1;
  }
}
