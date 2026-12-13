import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const planPath = 'scripts/release/plan.json';
const pagePaths = /^(admin|h5)-ui\/(?:src\/|public\/|index\.html$|vite\.config\.ts$)/;
const releaseTests = new Map([
  ['build-and-push.sh', 'test_build_and_push.py'],
  ['release-h5.py', 'test_h5_release.py'],
  ['release-state.py', 'test_release_state.py'],
  ['verify-candidate.py', 'test_verify_candidate.py'],
  ['verify-from-ecs.sh', 'test_selective_release_entry.py'],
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

export function ciScope(paths, exists = existsSync) {
  if (!paths?.length) return 'full';
  if (paths.every(docsOnly)) return 'docs';
  if (paths.every(path => docsOnly(path) || hasReleaseTest(path, exists))) return 'release';
  return 'full';
}

export function reviewTestChanges(paths, readPlan) {
  const application = paths.some(path => /^(?:admin-ui|h5-ui|migrations)\//.test(path)
    || (path.startsWith('src/') && path !== 'src/release/plan.ts')
    || (path.startsWith('services/') && !path.startsWith('services/voiceprint/'))
    || /^(?:\.env\.example|\.dockerignore|compose\.yaml|Dockerfile|package\.json|pnpm-lock\.yaml)$/.test(path));
  if (application && !paths.includes(planPath)) {
    throw new Error('业务改动须更新 scripts/release/plan.json。');
  }
  const pageRoles = new Set(paths.flatMap(path => pagePaths.exec(path)?.[1] ?? []));
  if (pageRoles.size) {
    const plan = readPlan();
    for (const role of pageRoles) {
      if (!Array.isArray(plan.services) || !plan.services.includes(role)) {
        throw new Error(`发布清单 services 缺少 ${role}，本次改动涉及该服务的页面。`);
      }
    }
  }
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
    if (process.env.CI_TARGET_BRANCH === 'test' && paths) {
      reviewTestChanges(paths, () => JSON.parse(readFileSync(planPath, 'utf8')));
    }
    appendFileSync(process.env.GITHUB_OUTPUT, `mode=${ciScope(paths)}\n`);
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exitCode = 1;
  }
}
