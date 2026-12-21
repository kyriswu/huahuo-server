// Local checks only. Never print the environment or contact a vendor.
const env = process.env;
if (['worker','scheduler'].includes(env.SERVICE_ROLE) && env.WORLD_ENABLED === 'true') {
  const remote = env.WORLD_REMOTE_ENABLED === 'true';
  if (remote && env.WORLD_SOURCE_FILE?.trim()) throw Error('WORLD_SOURCE_CONFLICT');
  if (env.SERVICE_ROLE === 'worker') {
    if (!env.MANTICORE_URL?.trim() || !/^[a-f0-9]{64}$/.test(env.MANTICORE_TOKEN?.trim() ?? '')) {
      throw Error('WORLD_STORE_CONFIGURATION_INVALID');
    }
    if (remote && (env.WORKER_QUEUES ?? 'maintenance').split(',').includes('maintenance')) {
      const provider = env.FUNASR_COMPUTE_PROVIDER?.trim();
      const fixed = provider === 'fixed' && env.FUNASR_COMPUTE_FIXED_BASE_URL?.trim();
      const ack = (provider === 'ack-cpu' || (provider === 'acs' && env.FUNASR_COMPUTE_FALLBACK?.trim() === 'ack-cpu'))
        && env.FUNASR_ACK_BASE_URL?.trim() && env.FUNASR_ACK_SCALING_ENABLED?.trim() === 'true' && env.APP_ENV === 'test';
      const hasVendor = env.JUSTONE_API_TOKEN?.trim() || env.TIKHUB_API_TOKEN?.trim();
      if ((!fixed && !ack) || !env.FUNASR_API_TOKEN?.trim() || !hasVendor) {
        throw Error('WORLD_REMOTE_CONFIGURATION_INVALID');
      }
    }
  }
}
