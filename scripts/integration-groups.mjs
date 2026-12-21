// The GitHub matrix uses three disjoint suites. Keep the two original local
// groups so the full Milvus run and existing development commands stay intact.
const dedicated = new Map([
  ['funasr', ['tests/integration/funasr-workflow.test.ts']],
  ['workflows', [
    'tests/integration/document-extraction.test.ts',
    'tests/integration/knowledge-base.test.ts',
    'tests/integration/task-invariants.test.ts',
    'tests/integration/voiceprint-app.test.ts',
    'tests/integration/task-delivery-repair.test.ts',
    'tests/integration/task-reservations.test.ts',
    'tests/integration/release-drain.test.ts',
  ]],
]);

export const ciIntegrationGroups = [...dedicated.keys(), 'remaining'];

export function integrationGroup(args) {
  const option = args.find(arg => arg.startsWith('--ci-group'));
  if (!option) return;
  const name = option.slice('--ci-group='.length);
  const milvusRest = name === 'rest' && args.length === 2 && args.includes('--milvus');
  if ((args.length !== 1 && !milvusRest) || !option.startsWith('--ci-group=')
      || (name !== 'rest' && name !== 'remaining' && !dedicated.has(name))) {
    throw new Error('TEST_INVALID_CI_GROUP');
  }
  const include = dedicated.get(name);
  const exclude = name === 'rest' ? dedicated.get('funasr') : [...dedicated.values()].flat();
  return {
    name,
    // New files are discovered by the remainder. Keep each Vitest cache isolated.
    suite: include
      ? ['exec', 'vitest', 'run', ...include, '--exclude', '**/.local/**', '--no-cache']
      : ['test:integration:inner', ...exclude.flatMap(path => ['--exclude', path]), '--no-cache'],
    ownsEvidence: path => include ? include.includes(path) : !exclude.includes(path),
  };
}

export function compatibilityTestPassed(report, path, caseName) {
  const files = report.testResults.filter(file => file.name === path);
  if (files.length !== 1) return false;
  const assertions = files[0].assertionResults;
  // Older manifests name the whole file. Every case must have run in that mode.
  if (caseName === undefined) return assertions.length > 0 && assertions.every(test => test.status === 'passed');
  const matches = assertions.filter(test => test.fullName === caseName);
  return matches.length === 1 && matches[0].status === 'passed';
}
