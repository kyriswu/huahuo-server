import type { Env } from './config.js';

export interface TianlaiConfig {
  secretId: string;
  secretKey: string;
  hotwords?: string;
}

export function loadTianlaiConfig(env: Env, hasAcsPool: boolean): TianlaiConfig | undefined {
  const enabled = env.TENCENT_TIANLAI_ENABLED ?? 'false';
  if (enabled === 'false') return;
  if (enabled !== 'true' || !hasAcsPool) throw new Error('INVALID_CONFIG:TENCENT_TIANLAI_ENABLED');
  const secretId = env.TENCENT_TIANLAI_SECRET_ID?.trim();
  const secretKey = env.TENCENT_TIANLAI_SECRET_KEY?.trim();
  if (!secretId || !secretKey || /\s/u.test(secretId + secretKey)) throw new Error('INVALID_CONFIG:TENCENT_TIANLAI_CREDENTIALS');
  const hotwords = env.TENCENT_TIANLAI_HOTWORDS?.trim();
  if (hotwords) {
    const words = hotwords.split(',');
    if (words.length > 128 || words.some(word => !/^[\p{L}\p{N}]{1,30}\|(?:[1-9]|10|11)$/u.test(word)
      || (word.match(/\p{Script=Han}/gu)?.length ?? 0) > 10)) {
      throw new Error('INVALID_CONFIG:TENCENT_TIANLAI_HOTWORDS');
    }
  }
  return { secretId, secretKey, hotwords };
}
