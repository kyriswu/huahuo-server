import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
// @ts-expect-error Host tooling runs as plain JavaScript.
import { integrationGroup, compatibilityTestPassed, ciIntegrationGroups } from '../../scripts/integration-groups.mjs';

it('keeps serial and fixture modes intact, rejecting ambiguous CI selections', () => {
  expect(integrationGroup([])).toBeUndefined();
  expect(integrationGroup(['--milvus', '--voiceprint'])).toBeUndefined();
  expect(() => integrationGroup(['--ci-group=unknown'])).toThrow('TEST_INVALID_CI_GROUP');
  expect(integrationGroup(['--ci-group=rest', '--milvus'])?.suite).toEqual(integrationGroup(['--ci-group=rest'])?.suite);
  expect(() => integrationGroup(['--ci-group=funasr', '--milvus'])).toThrow('TEST_INVALID_CI_GROUP');
});

it('covers the complete Vitest inventory exactly once and verifies evidence in the owning group', () => {
  const workflow = readFileSync('.github/workflows/release-smoke-check.yml', 'utf8');
  const matrix = /^\s+group: \[([\w,-]+(?: [\w,-]+)*)\]\s*$/m.exec(workflow);
  expect(matrix).not.toBeNull();
  const names = matrix![1]!.split(',').map(name => name.trim());
  expect(names.sort()).toEqual([...ciIntegrationGroups].sort());
  const groups = names.map(name => integrationGroup(['--ci-group=' + name]));
  const list = (filters: string[]) => execFileSync(process.execPath,
    ['node_modules/vitest/vitest.mjs', 'list', '--filesOnly', ...filters], { encoding: 'utf8' })
    .trim().split(/\r?\n/).filter(Boolean);
  const all = ['tests/integration', '--exclude', '**/.local/**'];
  const parallel = groups.flatMap(group => {
    const filters = group.suite[0] === 'test:integration:inner'
      ? [...all, ...group.suite.slice(1)] : group.suite.slice(3);
    const files = list(filters);
    expect(files.length).toBeGreaterThan(0);
    for (const path of files) expect(groups.filter(g => g.ownsEvidence(path))).toEqual([group]);
    return files;
  });
  expect(parallel.sort()).toEqual(list(all).sort());
  // The serial development and Milvus paths still cover the same inventory.
  const legacy = ['funasr', 'rest'].flatMap(name => {
    const group = integrationGroup(['--ci-group=' + name]);
    return list(group.suite[0] === 'test:integration:inner' ? [...all, ...group.suite.slice(1)] : group.suite.slice(3));
  });
  expect(legacy.sort()).toEqual(parallel);
}, 15_000);

it('requires the named compatibility case to run exactly once and pass', () => {
  const path = '/suite/legacy.test.ts';
  const check = (statuses: string[], caseName?: string) => compatibilityTestPassed({ testResults: [{
    name: path, assertionResults: [
      { fullName: 'other case', status: 'passed' },
      ...statuses.map(status => ({ fullName: 'legacy read', status })),
    ],
  }] }, path, caseName);
  expect(check(['passed'], 'legacy read')).toBe(true);
  for (const statuses of [[], ['pending'], ['failed'], ['passed', 'passed']]) {
    expect(check(statuses, 'legacy read')).toBe(false);
  }
  expect(check(['pending'])).toBe(false);
  expect(check(['passed'])).toBe(true);
});
