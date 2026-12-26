// Validate the effective candidate environment without making paid requests.
const env = process.env;
if (env.SERVICE_ROLE === 'worker' || env.SERVICE_ROLE === 'scheduler') {
  if (env.WORLD_ENABLED !== 'true' || env.WORLD_REMOTE_ENABLED !== 'true' || env.WORLD_SOURCE_FILE?.trim()) {
    throw Error('WORLD_REMOTE_CONFIGURATION_INVALID');
  }
}
if (env.SERVICE_ROLE === 'worker') {
  if (env.WORKER_QUEUES && !env.WORKER_QUEUES.split(',').includes('maintenance')) throw Error('WORLD_MAINTENANCE_REQUIRED');
  if (!env.JUSTONE_API_TOKEN?.trim() || !env.TIKHUB_API_TOKEN?.trim()) throw Error('WORLD_PROVIDER_MISSING');
  const jev = await import('../../../../dist/config/jev.js');
  if (!jev.loadJevConfig(env)) throw Error('WORLD_TAGGING_MODEL_MISSING');
}
