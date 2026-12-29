import { getProxyForUrl } from 'proxy-from-env';
import { validateEgress } from '../../../../dist/config/egress.js';

const env = process.env;
if (['api-server', 'worker'].includes(env.SERVICE_ROLE)) {
  validateEgress(env.SERVICE_ROLE, env);
  if (!env.HTTPS_PROXY || env.NODE_USE_ENV_PROXY !== '1' || !env.NO_PROXY
      || env.TYPESAFE_PROXY_URL || env.TENCENT_ASR_PROXY_URL) throw Error('EGRESS_CONFIG_INVALID');
  for (const host of ['localhost', '127.0.0.1', 'huahuo-api', 'huahuo-agent', 'internal.svc.cluster.local']) {
    if (getProxyForUrl('https://' + host)) throw Error('EGRESS_INTERNAL_PROXY');
  }
  for (const host of ['coze-js-api.devtool.uk', 'jevmodel.org', 'sts.tencentcloudapi.com',
    'asr.tencentcloudapi.com', 'api.justoneapi.com', 'api.tikhub.io', 'api.dataxapi.com']) {
    if (getProxyForUrl('https://' + host) !== env.HTTPS_PROXY) throw Error('EGRESS_PUBLIC_DIRECT');
  }
}
