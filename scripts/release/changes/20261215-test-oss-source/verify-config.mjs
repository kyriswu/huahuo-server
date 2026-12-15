const env = process.env;

if (env.SERVICE_ROLE === 'api-server' || env.SERVICE_ROLE === 'worker') {
  if (env.APP_ENV !== 'test' || env.STORAGE_DRIVER !== 'aliyun-oss' || !env.STORAGE_ALIYUN_OSS_BUCKET) {
    throw new Error('TEST_OSS_SOURCE_SCOPE_INVALID');
  }

  const endpoint = new URL(env.STORAGE_ALIYUN_OSS_PUBLIC_ENDPOINT || env.STORAGE_ALIYUN_OSS_ENDPOINT);
  const bucketPrefix = env.STORAGE_ALIYUN_OSS_BUCKET + '.';
  const host = endpoint.hostname.startsWith(bucketPrefix) ? endpoint.hostname : bucketPrefix + endpoint.hostname;
  if (endpoint.protocol !== 'https:' || env.RAG_SOURCE_ALLOWED_HOSTS?.trim() !== host) {
    throw new Error('TEST_OSS_SOURCE_HOST_MISMATCH');
  }
}
