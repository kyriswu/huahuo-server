import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkedComparisonBase, ciScope, h5LayoutPackageChanged, h5LayoutRequired, reviewTestChanges } from './check-ci-scope.mjs';

const plan = 'scripts/release/plan.json';
const releaseScript = 'deploy/k8s/verify-candidate.py';
const docs = 'docs/runbooks/test-server-release.md';

test('a cancelled or unverified push base cannot hide checks inside a full run', () => {
  const base = 'a'.repeat(40);
  assert.equal(checkedComparisonBase(base, 'push', () => 'success'), base);
  for (const result of ['cancelled', 'failure', '', 'skipped']) {
    assert.equal(checkedComparisonBase(base, 'push', () => result), undefined);
  }
  assert.equal(checkedComparisonBase(base, 'push', () => { throw Error('unavailable'); }), undefined);
  assert.equal(checkedComparisonBase(base, 'pull_request', () => { throw Error('unexpected lookup'); }), base);
  assert.equal(checkedComparisonBase(undefined, 'workflow_dispatch'), undefined);
});

test('only uses the short suite for documentation and release files with a matching test', () => {
  assert.equal(ciScope([docs]), 'docs');
  assert.equal(ciScope([releaseScript, docs], () => true), 'release');
  assert.equal(ciScope([releaseScript], () => false), 'full');
  assert.equal(ciScope([releaseScript, plan], () => true), 'full');
  assert.equal(ciScope(['docs/build.sh']), 'full');
  assert.equal(ciScope(undefined), 'full');
});

test('keeps shared release routing and the active backfill document in full CI', () => {
  assert.equal(ciScope(['deploy/k8s/verify-from-ecs.sh'], () => true), 'full');
  assert.equal(ciScope([docs], () => true, docs), 'full');
  assert.equal(ciScope([docs, releaseScript], () => true, docs), 'full');
  assert.equal(ciScope([docs], () => true, 'docs/other.md'), 'docs');
});

test('standalone Manticore changes run the release tests without the application suite', () => {
  const manifest = 'deploy/k8s/manticore/base/statefulset.yaml';
  const oldManifest = 'deploy/k8s/manticore/statefulset.yaml';
  const runner = 'deploy/k8s/manticore/release-test.py';
  const testFile = 'deploy/k8s/test_manticore_release.py';
  const renderer = 'deploy/k8s/manticore/render.py';
  const testOverlay = 'deploy/k8s/manticore/environments/test/statefulset.patch.yaml';
  const productionOverlay = 'deploy/k8s/manticore/environments/production/statefulset.patch.yaml';
  const productionConfig = 'deploy/k8s/manticore/environments/production/manticore.conf';
  assert.equal(ciScope([oldManifest, manifest, renderer, runner, testOverlay, productionOverlay, productionConfig, testFile],
    path => path === testFile), 'release');
  assert.equal(ciScope([manifest], () => false), 'full');
  assert.equal(ciScope([runner, plan], () => true), 'full');
  assert.equal(ciScope(['deploy/k8s/manticore/unknown.sh'], () => true), 'full');
  assert.equal(ciScope(['deploy/k8s/manticore/environments/production/unknown.yaml'], () => true), 'full');
});

test('requires a fresh plan for runtime files and configuration templates', () => {
  for (const file of ['admin-ui/src/console.tsx', 'migrations/0042_new.sql', 'scripts/healthcheck.mjs',
    '.env.compose.cloud.example', '.env.example', 'scripts/release/changes/example/verify-db.sql']) {
    assert.throws(() => reviewTestChanges([file]), /须更新/);
    assert.doesNotThrow(() => reviewTestChanges([file, plan]));
  }
  assert.doesNotThrow(() => reviewTestChanges([docs, releaseScript, 'services/voiceprint/app.py']));
  assert.doesNotThrow(() => reviewTestChanges(['h5-ui/tests/layout.test.mjs', 'h5-ui/tests/layout-scale.test.mjs']));
  assert.throws(() => reviewTestChanges(['shared-ui/asset-graph/api.js']), /须更新/);
  assert.throws(() => reviewTestChanges(['h5-ui/tests/layout.test.mjs', 'h5-ui/src/graph/layout-core.js']), /须更新/);
});

test('runs full-capacity H5 layout checks for graph behavior and relevant dependencies', () => {
  for (const path of ['shared-ui/asset-graph/layout-core.js', 'h5-ui/src/graph/layout-core.js', 'h5-ui/src/graph/layout-cache.js',
    'h5-ui/src/graph/topology.js', 'h5-ui/src/graph/regions.js', 'h5-ui/tests/layout-scale.test.mjs',
    'pnpm-lock.yaml', 'package.json', 'h5-ui/package.json', 'h5-ui/vite.config.ts', 'vitest.config.mts', '.npmrc']) {
    assert.equal(h5LayoutRequired([path]), true, path);
  }
  assert.equal(h5LayoutRequired(undefined), true);
  assert.equal(h5LayoutRequired([]), true);
  for (const path of ['src/modules/identity/jwt.ts', 'migrations/0002_new.sql', 'h5-ui/src/app-bridge.js',
    'h5-ui/src/graph/component.css', 'h5-ui/src/graph/README.md', 'h5-ui/tests/app-bridge.test.mjs',
    '.github/workflows/release-smoke-check.yml', docs]) {
    assert.equal(h5LayoutRequired([path]), false, path);
  }
  assert.equal(h5LayoutRequired(['h5-ui/src/graph/layout-core.js', 'package.json'], () => false), true);
  assert.equal(h5LayoutRequired(['package.json'], () => false), false);
});

test('only ignores the ordinary test command when comparing package configuration', () => {
  const before = { type: 'module', scripts: { test: 'vitest run', prepare: 'node prepare.js' }, dependencies: { 'd3-force': '3.0.0' } };
  const after = { ...before, scripts: { ...before.scripts, test: 'vitest run tests/unit h5-ui/tests' } };
  assert.equal(h5LayoutPackageChanged(before, after), false);
  assert.equal(h5LayoutPackageChanged(before, { ...after, type: 'commonjs' }), true);
  assert.equal(h5LayoutPackageChanged(before, { ...after, scripts: { ...after.scripts, prepare: 'node other.js' } }), true);
  assert.equal(h5LayoutPackageChanged(before, { ...after, dependencies: { 'd3-force': '4.0.0' } }), true);
  assert.equal(h5LayoutPackageChanged(null, after), true);
});
