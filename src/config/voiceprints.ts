import type { Env, Role } from './config.js';

export type VoiceprintConfig =
  | { role: 'api-server'; consentVersion: string }
  | { role: 'worker'; baseUrl: string; token: string; key: Buffer; keyVersion: string };

export function loadVoiceprintConfig(role: Role, env: Env): VoiceprintConfig | undefined {
  if (role !== 'api-server' && role !== 'worker') return;
  const address = env.VOICEPRINT_BASE_URL?.trim();
  if (!address) return;
  const baseUrl = URL.parse(address);
  if (!baseUrl || !['http:', 'https:'].includes(baseUrl.protocol) || baseUrl.username || baseUrl.password
      || baseUrl.search || baseUrl.hash || baseUrl.pathname !== '/') {
    throw new Error('INVALID_CONFIG:VOICEPRINT_BASE_URL');
  }
  if (role === 'api-server') {
    const consentVersion = env.VOICEPRINT_CONSENT_VERSION?.trim() || 'v1';
    if (!/^[A-Za-z0-9._-]{1,64}$/u.test(consentVersion)) throw new Error('INVALID_CONFIG:VOICEPRINT_CONSENT_VERSION');
    return { role, consentVersion };
  }
  const token = env.VOICEPRINT_API_TOKEN?.trim();
  const encoded = env.VOICEPRINT_ENCRYPTION_KEY?.trim();
  const keyVersion = env.VOICEPRINT_KEY_VERSION?.trim() || 'v1';
  if (!token || !/^[!-~]+$/u.test(token)) throw new Error('INVALID_CONFIG:VOICEPRINT_API_TOKEN');
  if (!encoded || !/^[0-9a-f]{64}$/iu.test(encoded)) throw new Error('INVALID_CONFIG:VOICEPRINT_ENCRYPTION_KEY');
  if (!/^[A-Za-z0-9._-]{1,64}$/u.test(keyVersion)) throw new Error('INVALID_CONFIG:VOICEPRINT_KEY_VERSION');
  return { role, baseUrl: baseUrl.origin, token, key: Buffer.from(encoded, 'hex'), keyVersion };
}
