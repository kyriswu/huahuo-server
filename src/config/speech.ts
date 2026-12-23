import type { Env, Role } from './config.js';

export interface SpeechConfig {
  appId: string;
  secretId: string;
  secretKey: string;
  proxyUrl?: string;
}

/** Only the API role may load the permanent STS issuer credentials. */
export function loadSpeechConfig(role: Role, env: Env): SpeechConfig | undefined {
  if (role !== 'api-server') return;
  const enabled = env.TENCENT_ASR_ENABLED ?? 'false';
  if (!['true', 'false'].includes(enabled)) throw new Error('INVALID_CONFIG:TENCENT_ASR_ENABLED');
  if (enabled === 'false') return;
  const required = (key: string) => {
    const value = env[key]?.trim();
    if (!value || /\s/u.test(value)) throw new Error('INVALID_CONFIG:' + key);
    return value;
  };
  const appId = required('TENCENT_ASR_APP_ID');
  if (!/^[1-9][0-9]{0,19}$/u.test(appId)) throw new Error('INVALID_CONFIG:TENCENT_ASR_APP_ID');
  const proxyUrl = env.TENCENT_ASR_PROXY_URL?.trim();
  if (proxyUrl) {
    try {
      const url = new URL(proxyUrl);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== '/') throw new Error();
    } catch { throw new Error('INVALID_CONFIG:TENCENT_ASR_PROXY_URL'); }
  }
  return { ...(proxyUrl ? { proxyUrl } : {}), appId, secretId: required('TENCENT_ASR_SECRET_ID'), secretKey: required('TENCENT_ASR_SECRET_KEY') };
}
