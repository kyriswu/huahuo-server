import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkedComparisonBase, ciScope, reviewTestChanges } from './check-ci-scope.mjs';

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
});
