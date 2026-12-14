// Keep slow, independent workflows off the default lane. New files always
// belong to rest, using the same Vitest discovery as the serial command.
const dedicated = new Map([
  ['funasr', 'tests/integration/funasr-workflow.test.ts'],
]);

export function integrationGroup(args) {
  const option = args.find(arg => arg.startsWith('--ci-group'));
  if (!option) return;
  const name = option.slice('--ci-group='.length);
  const milvusRest = name === 'rest' && args.length === 2 && args.includes('--milvus');
  if ((args.length !== 1 && !milvusRest) || !option.startsWith('--ci-group=') || (name !== 'rest' && !dedicated.has(name))) {
    throw new Error('TEST_INVALID_CI_GROUP');
  }
  const file = dedicated.get(name);
  const files = [...dedicated.values()];
  return {
    name,
    // Parallel Vitest processes must not share the on-disk results cache.
    suite: file
      ? ['exec', 'vitest', 'run', file, '--exclude', '**/.local/**', '--no-cache']
      : ['test:integration:inner', ...files.flatMap(path => ['--exclude', path]), '--no-cache'],
    ownsEvidence: path => file ? file === path : !files.includes(path),
  };
}
