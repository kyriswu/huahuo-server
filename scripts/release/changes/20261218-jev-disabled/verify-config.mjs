// This rollout installs the library without enabling inference. Do not print any values.
if (['api-server', 'worker'].includes(process.env.SERVICE_ROLE)
  && (process.env.TYPESAFE_API_KEY?.trim() || process.env.JEV_QUOTA_SCOPE?.trim())) {
  throw new Error('JEV_MUST_REMAIN_DISABLED');
}
