const role = process.env.SERVICE_ROLE;
if (role === 'api-server' && process.env.ASSET_GRAPH_ENABLED !== 'false') {
  throw new Error('Asset graph API must be paused during this cutover');
}
if (role === 'worker' && process.env.ASSET_GRAPH_COMPUTE !== 'false') {
  throw new Error('Asset graph worker must be paused during this cutover');
}
