// Test ACK only. Assert the reviewed policy without printing any configuration.
const env = process.env;
const policy = {
  JEV_MODEL: 'jev-1.16.0',
  JEV_RPS_LIMIT: '1',
  JEV_TPS_LIMIT: '5000',
  JEV_MAX_IN_FLIGHT: '1',
  JEV_QUOTA_SCOPE: 'huahuo-test',
  JEV_QUOTA_HEADROOM: '0.2',
  JEV_QUOTA_REVISION: '1',
};
if (['worker', 'api-server'].includes(env.SERVICE_ROLE)) {
  if (env.APP_ENV !== 'test' || !/^[!-~]+$/.test(env.TYPESAFE_API_KEY || '')
      || Object.entries(policy).some(([key, value]) => env[key] !== value)
      || env.JEV_PRINCIPAL_RPS?.trim()) throw new Error('JEV_TEST_CONFIGURATION_INVALID');
} else if (env.TYPESAFE_API_KEY?.trim() || env.JEV_QUOTA_SCOPE?.trim()) {
  throw new Error('JEV_UNEXPECTED_ROLE');
}
