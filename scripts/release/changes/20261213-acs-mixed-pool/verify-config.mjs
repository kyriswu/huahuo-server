if (process.env.SERVICE_ROLE === 'worker') {
  const limit = process.env.FUNASR_COMPUTE_MAX_PODS?.trim();
  const cpuImage = process.env.FUNASR_COMPUTE_CPU_IMAGE?.trim();
  const acs = process.env.FUNASR_COMPUTE_PROVIDER === 'acs';
  const pinnedImage = /^[A-Za-z0-9][A-Za-z0-9._:/-]*@sha256:[a-f0-9]{64}$/u;
  if ((limit && (!acs || !/^[1-5]$/u.test(limit))) || (cpuImage && (!limit || !pinnedImage.test(cpuImage)))) {
    throw new Error('INVALID_ASR_POOL_CONFIGURATION');
  }
}
