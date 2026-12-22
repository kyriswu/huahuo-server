// This rollout installs the services without starting paid collection or exposing a listener.
const env = process.env;
function off(key) {
  if (env[key] !== undefined && env[key] !== 'false') throw Error('WORLD_DEPLOYMENT_SWITCH_UNEXPECTED');
}
if (['worker', 'scheduler'].includes(env.SERVICE_ROLE)) {
  off('WORLD_ENABLED');
  off('WORLD_REMOTE_ENABLED');
  if (env.WORLD_SOURCE_FILE?.trim()) throw Error('WORLD_SOURCE_FILE_UNEXPECTED');
}
if (env.SERVICE_ROLE === 'api-server') {
  off('WORLD_SEARCH_ENABLED');
  off('WORLD_SEARCH_MTLS_ENABLED');
  off('WORLD_SAG2_ENABLED');
  if (!/^[012]$/.test(env.WORLD_SAG2_MAX_HOPS ?? '1')) throw Error('WORLD_HOPS_INVALID');
}
