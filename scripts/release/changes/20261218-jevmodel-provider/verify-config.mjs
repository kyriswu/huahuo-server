const env = process.env;
if (['api-server', 'worker'].includes(env.SERVICE_ROLE)) {
  const keys = (env.JEVMODEL_API_KEYS ?? '').split(',').map(key => key.trim());
  if (env.APP_ENV !== 'test' || env.JEV_PROVIDER?.trim() !== 'jevmodel'
      || env.JEVMODEL_MODEL?.trim() !== 'jev-1.14.0' || keys.length !== 3
      || new Set(keys).size !== 3 || keys.some(key => !/^sk-[A-Za-z0-9]+$/.test(key)))
    throw Error('JEVMODEL_TEST_CONFIGURATION_INVALID');
} else if (env.JEVMODEL_API_KEYS?.trim() || env.JEVMODEL_API_KEY?.trim()) {
  throw Error('JEVMODEL_UNEXPECTED_ROLE');
}
