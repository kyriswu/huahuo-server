if (process.env.SERVICE_ROLE === 'admin' && process.env.STORAGE_DRIVER === 'aliyun-oss') {
  const url = URL.parse(process.env.APP_PUBLIC_BASE_URL ?? '');
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password
    || (process.env.APP_ENV === 'production' && url.protocol !== 'https:')) {
    throw new Error('APP_CONFIG_FILE_URL_UNAVAILABLE');
  }
}
