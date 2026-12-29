import { getProxyForUrl } from 'proxy-from-env';
import type { Env, Role } from './config.js';

function proxyAddress(value: string | undefined, key: string) {
  if (!value?.trim()) return;
  const url = URL.parse(value.trim());
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password
      || url.pathname !== '/' || url.search || url.hash) throw new Error('INVALID_CONFIG:' + key);
  return url.origin;
}

export function loadEgress(env: Env) {
  const cluster = Boolean(env.KUBERNETES_SERVICE_HOST?.trim());
  const proxy = proxyAddress(env.HTTPS_PROXY, 'HTTPS_PROXY');
  const download = proxyAddress(env.WORKER_DOWNLOAD_HTTPS_PROXY, 'WORKER_DOWNLOAD_HTTPS_PROXY');
  if (cluster) {
    if (!proxy) throw new Error('INVALID_CONFIG:HTTPS_PROXY');
    if (!proxy.startsWith('http://') || env.HTTPS_PROXY !== env.HTTPS_PROXY?.trim()) throw new Error('INVALID_CONFIG:HTTPS_PROXY');
    if (env.NODE_USE_ENV_PROXY !== '1') throw new Error('INVALID_CONFIG:NODE_USE_ENV_PROXY');
    if (!env.NO_PROXY?.trim() || env.NO_PROXY.split(',').some(entry => /[\s*]/u.test(entry.trim())))
      throw new Error('INVALID_CONFIG:NO_PROXY');
    if (env.HTTP_PROXY?.trim()) throw new Error('INVALID_CONFIG:HTTP_PROXY');
    // Node and SDKs can prefer lowercase variables or use ALL_PROXY as a fallback.
    for (const key of ['https_proxy', 'http_proxy', 'no_proxy', 'ALL_PROXY', 'all_proxy']) {
      if (env[key]?.trim()) throw new Error('INVALID_CONFIG:' + key);
    }
  }
  return { cluster, proxy, download };
}

export function validateEgress(role: Role, env: Env) {
  if (role !== 'api-server' && role !== 'worker') return;
  const { cluster } = loadEgress(env);
  if (!cluster || env !== process.env) return;
  // Check the actual process environment used by Node and proxy-from-env.
  const internal = [env.HUAHUO_AGENT_BASE_URL, env.MANTICORE_URL, env.WORLD_SEARCH_MANTICORE_URL,
    env.STORAGE_ALIYUN_OSS_ENDPOINT, env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT];
  const embedding = URL.parse(env.RAG_EMBEDDING_BASE_URL ?? '');
  if (embedding?.hostname.includes('-vpc-')) internal.push(embedding.href);
  if (internal.some(url => url && getProxyForUrl(url))) throw new Error('INVALID_CONFIG:NO_PROXY');
}
