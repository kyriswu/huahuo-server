if (process.env.SERVICE_ROLE === 'api-server') {
  const env = process.env;
  if (env.TENCENT_ASR_ENABLED !== 'true'
    || !/^[1-9][0-9]{0,19}$/u.test(env.TENCENT_ASR_APP_ID ?? '')
    || ['TENCENT_ASR_SECRET_ID', 'TENCENT_ASR_SECRET_KEY'].some(key => !env[key] || /\s/u.test(env[key]))) {
    throw new Error('RELEASE_SPEECH_CONFIG_INVALID');
  }
}
