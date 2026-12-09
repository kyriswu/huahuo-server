const { SERVICE_ROLE: role, APP_ENV: env, APP_PUBLIC_BASE_URL: base, STORAGE_DRIVER: storage } = process.env;
if (role === 'admin' || role === 'api-server') {
  const url = URL.parse(base ?? '');
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password
    || (env === 'production' && url.protocol !== 'https:')) {
    throw new Error('APP_CONFIG_FILE_URL_UNAVAILABLE');
  }
  if (env === 'test' && (url.origin !== 'https://test-api.hzkeyouxiang.cn' || storage !== 'aliyun-oss')) {
    throw new Error('APP_CONFIG_TEST_FILE_STORAGE_INVALID');
  }
}
