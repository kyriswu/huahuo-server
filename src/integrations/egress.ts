import { getProxyForUrl } from 'proxy-from-env';
import { loadEgress } from '../config/egress.js';

// SDKs and pinned-IP downloads choose a transport explicitly. Ordinary fetch
// uses Node's environment proxy and its process-wide connection pool.
export function publicProxyForUrl(url: string | URL) {
  const proxy = getProxyForUrl(url.toString());
  if (process.env.KUBERNETES_SERVICE_HOST?.trim()) {
    const { proxy: required } = loadEgress(process.env);
    if (!proxy || new URL(proxy).origin !== required || new URL(url).protocol !== 'https:') {
      throw new Error('PUBLIC_PROXY_REQUIRED');
    }
  }
  return proxy;
}
