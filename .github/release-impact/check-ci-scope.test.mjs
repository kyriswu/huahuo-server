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

test('keeps shared release routing and the active backfill document in full CI', () => {
  assert.equal(ciScope(['deploy/k8s/verify-from-ecs.sh'], () => true), 'full');
  assert.equal(ciScope([docs], () => true, docs), 'full');
  assert.equal(ciScope([docs, releaseScript], () => true, docs), 'full');
  assert.equal(ciScope([docs], () => true, 'docs/other.md'), 'docs');
});

test('requires a fresh plan for runtime files and configuration templates', () => {
  for (const file of ['admin-ui/src/console.tsx', 'migrations/0042_new.sql', 'scripts/healthcheck.mjs',
    '.env.compose.cloud.example', '.env.example', 'scripts/release/changes/example/verify-db.sql']) {
    assert.throws(() => reviewTestChanges([file]), /须更新/);
    assert.doesNotThrow(() => reviewTestChanges([file, plan]));
  }
  assert.doesNotThrow(() => reviewTestChanges([docs, releaseScript, 'services/voiceprint/app.py']));
});
