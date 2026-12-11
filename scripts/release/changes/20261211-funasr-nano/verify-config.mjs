const role = process.env.SERVICE_ROLE;

if (role === 'worker' || role === 'api-server') {
  if (process.env.FUNASR_COMPUTE_PROVIDER !== 'ack-cpu' || process.env.FUNASR_ACK_SCALING_ENABLED !== 'true') {
    throw new Error('FUNASR_WORKER_STAGE_REQUIRES_ACK_CPU_CONFIG');
  }
}
