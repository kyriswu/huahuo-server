import { getProxyForUrl } from 'proxy-from-env';

const env = process.env;
if (['api-server', 'worker'].includes(env.SERVICE_ROLE)) {
  const embedding = URL.parse(env.RAG_EMBEDDING_BASE_URL ?? '');
  if (env.APP_ENV !== 'test' || env.RAG_PROVIDER_MODE !== 'live'
    || !embedding || embedding.protocol !== 'https:' || embedding.pathname !== '/api/v1'
    || !/^ws-[a-z0-9-]+-vpc-[a-z0-9-]+[.]cn-beijing[.]maas[.]aliyuncs[.]com$/u.test(embedding.hostname)
    || embedding.username || embedding.password || embedding.port || embedding.search || embedding.hash
    || !/^sk-[!-~]+$/u.test(env.RAG_EMBEDDING_API_KEY ?? '')
    || (env.NODE_USE_ENV_PROXY === '1' && getProxyForUrl(embedding))) process.exitCode = 1;
}
