// Keep slow, independent workflows off the default lane. New files always
// belong to rest, using the same Vitest discovery as the serial command.
const workerFiles = [
  'tests/integration/funasr-workflow.test.ts',
  'tests/integration/task-invariants.test.ts',
  'tests/integration/task-delivery-repair.test.ts',
  'tests/integration/content-assets.test.ts',
];

export function integrationGroup(args) {
  const option = args.find(arg => arg.startsWith('--ci-group'));
  if (!option) return;
  const name = option.slice('--ci-group='.length);
  const milvusRest = name === 'rest' && args.length === 2 && args.includes('--milvus');
  if ((args.length !== 1 && !milvusRest) || !option.startsWith('--ci-group=') || (name !== 'rest' && name !== 'funasr')) {
    throw new Error('TEST_INVALID_CI_GROUP');
  }
  const workerGroup = name === 'funasr';
  return {
    name,
    // Parallel Vitest processes must not share the on-disk results cache.
    suite: workerGroup
      ? ['exec', 'vitest', 'run', ...workerFiles, '--exclude', '**/.local/**', '--no-cache']
      : ['test:integration:inner', ...workerFiles.flatMap(path => ['--exclude', path]), '--no-cache'],
    ownsEvidence: path => workerGroup === workerFiles.includes(path),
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
