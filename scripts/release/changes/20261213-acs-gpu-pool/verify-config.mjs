if (process.env.SERVICE_ROLE === 'worker') {
  const max = process.env.FUNASR_COMPUTE_MAX_PODS?.trim();
  if (max && (process.env.FUNASR_COMPUTE_PROVIDER !== 'acs' || !/^[12]$/.test(max))) {
    throw new Error('INVALID_ASR_POOL_CONFIGURATION');
  }
}
