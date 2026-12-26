const { APP_ENV, SERVICE_ROLE, FUNASR_COMPUTE_PROVIDER, FUNASR_COMPUTE_GPU_WORKERS } = process.env;

if (APP_ENV === 'test' && SERVICE_ROLE === 'worker' && FUNASR_COMPUTE_PROVIDER?.trim() === 'acs') {
  const workers = FUNASR_COMPUTE_GPU_WORKERS?.trim() || 'auto';
  if (workers !== 'auto') throw new Error('FUNASR_TEST_GPU_WORKERS_REQUIRES_AUTO');
}
