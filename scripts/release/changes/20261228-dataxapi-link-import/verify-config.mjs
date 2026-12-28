// This test rollout must deliver the optional provider credential to the extraction Worker.
if (process.env.APP_ENV === 'test') {
  const key = process.env.DATAXAPI_KEY;
  if (process.env.SERVICE_ROLE === 'worker') {
    if (!key || !/^[!-~]+$/u.test(key)) throw new Error('RELEASE_DATAXAPI_CONFIG_INVALID');
  } else if (key) {
    throw new Error('RELEASE_DATAXAPI_SCOPE_INVALID');
  }
}
