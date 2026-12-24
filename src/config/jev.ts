import type { Env } from './config.js';

type JevConnection = {
  model: string;
  timeoutMs: number;
};
export type JevConfig = JevConnection & (
  | { provider?: 'typesafe'; apiKey: string; proxyUrl?: string }
  | { provider: 'jevmodel'; apiKeys: readonly string[] }
);

export function loadJevConfig(env: Env, options: {allowMissingModel?: boolean} = {}): JevConfig | undefined {
  const apiKey = env.TYPESAFE_API_KEY?.trim();
  const pool = env.JEVMODEL_API_KEYS?.trim();
  const single = env.JEVMODEL_API_KEY?.trim();
  const provider = env.JEV_PROVIDER?.trim() || (apiKey || !(pool || single) ? 'typesafe' : 'jevmodel');
  if (provider !== 'typesafe' && provider !== 'jevmodel') throw new Error('INVALID_CONFIG:JEV_PROVIDER');
  const apiKeys = pool ? pool.split(',').map(key => key.trim()) : single ? [single] : [];
  if (provider === 'typesafe' ? !apiKey : !apiKeys.length) return;
  const modelKey = provider === 'jevmodel' && env.JEVMODEL_MODEL?.trim() ? 'JEVMODEL_MODEL' : 'JEV_MODEL';
  const model = env[modelKey]?.trim() ?? '';
  const timeoutMs = Number(env.JEV_TIMEOUT_MS?.trim() || '10000');
  if ((model || !options.allowMissingModel) && !/^jev-\d+\.\d+\.\d+$/.test(model))
    throw new Error('INVALID_CONFIG:' + modelKey);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 120_000)
    throw new Error('INVALID_CONFIG:JEV_TIMEOUT_MS');
  if (provider === 'jevmodel') {
    if (apiKeys.some(key => !/^[!-~]+$/.test(key) || key.includes(',')) || new Set(apiKeys).size !== apiKeys.length)
      throw new Error('INVALID_CONFIG:' + (pool ? 'JEVMODEL_API_KEYS' : 'JEVMODEL_API_KEY'));
    if (!model) return;
    return Object.freeze({ provider, apiKeys: Object.freeze(apiKeys), model, timeoutMs });
  }
  if (!apiKey || !/^[!-~]+$/.test(apiKey)) throw new Error('INVALID_CONFIG:TYPESAFE_API_KEY');
  const proxyUrl = env.TYPESAFE_PROXY_URL?.trim();
  if (proxyUrl) {
    const proxy = URL.parse(proxyUrl);
    if (!proxy || !['http:', 'https:'].includes(proxy.protocol) || !proxy.hostname
        || proxy.username || proxy.password || proxy.pathname !== '/' || proxy.search || proxy.hash)
      throw new Error('INVALID_CONFIG:TYPESAFE_PROXY_URL');
  }
  if (!model) return;
  return Object.freeze({ apiKey, model, timeoutMs, ...(proxyUrl ? { proxyUrl } : {}) });
}
