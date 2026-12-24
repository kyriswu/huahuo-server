if (process.env.SERVICE_ROLE === 'worker' && process.env.APP_ENV === 'test') {
  const env = process.env;
  if (env.TENCENT_TIANLAI_ENABLED !== 'true' || env.FUNASR_COMPUTE_PROVIDER !== 'acs'
    || !env.FUNASR_COMPUTE_MAX_PODS || !env.TENCENT_TIANLAI_SECRET_ID || !env.TENCENT_TIANLAI_SECRET_KEY) {
    throw new Error('RELEASE_TIANLAI_CONFIG_INVALID');
  }
}
