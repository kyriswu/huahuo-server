import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ciScope, reviewTestChanges } from './check-ci-scope.mjs';

const plan = 'scripts/release/plan.json';
const releaseScript = 'deploy/k8s/verify-candidate.py';
const docs = 'docs/runbooks/test-server-release.md';

test('only uses the short suite for documentation and release files with a matching test', () => {
  assert.equal(ciScope([docs]), 'docs');
  assert.equal(ciScope([releaseScript, docs], () => true), 'release');
  assert.equal(ciScope([releaseScript], () => false), 'full');
  assert.equal(ciScope([releaseScript, plan], () => true), 'full');
  assert.equal(ciScope(['docs/build.sh']), 'full');
  assert.equal(ciScope(undefined), 'full');
});

test('requires a fresh plan for business changes and the exact service for UI changes', () => {
  const admin = 'admin-ui/src/console.tsx';
  const h5 = 'h5-ui/index.html';
  assert.throws(() => reviewTestChanges([admin]), /须更新/);
  assert.throws(() => reviewTestChanges(['migrations/0042_new.sql']), /须更新/);
  assert.throws(() => reviewTestChanges([admin, plan], () => ({ services: ['worker'] })), /缺少 admin/);
  assert.throws(() => reviewTestChanges([admin, h5, plan], () => ({ services: ['admin'] })), /缺少 h5/);
  assert.doesNotThrow(() => reviewTestChanges([admin, h5, plan], () => ({ services: ['admin', 'h5'] })));
  assert.doesNotThrow(() => reviewTestChanges([docs, releaseScript, 'services/voiceprint/app.py']));
});
