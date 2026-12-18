const env = process.env;
if (['api-server', 'worker'].includes(env.SERVICE_ROLE)) {
  if (env.APP_ENV !== 'test' || env.JEV_PROVIDER?.trim() !== 'typesafe'
      || env.JEV_MODEL?.trim() !== 'jev-1.16.0'
      || !/^[!-~]+$/.test(env.TYPESAFE_API_KEY?.trim() ?? '')
      || env.TYPESAFE_PROXY_URL?.trim() !== 'http://egress-proxy.net-ops:3128')
    throw Error('TYPESAFE_TEST_CONFIGURATION_INVALID');
} else if (env.TYPESAFE_PROXY_URL?.trim()) {
  throw Error('TYPESAFE_PROXY_UNEXPECTED_ROLE');
}
