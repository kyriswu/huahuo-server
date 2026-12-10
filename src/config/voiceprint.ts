import type { ClientConfig } from '@zilliz/milvus2-sdk-node';
import type { MatchPolicy } from '../integrations/voiceprint/client.js';
import { voiceprintConnection } from '../integrations/voiceprint/connection.js';
import { voiceprintTarget, type VoiceprintTarget } from '../integrations/voiceprint/schema.js';
import type { Env, Role } from './config.js';

export interface VoiceprintConfig {
  url: string;
  token: string;
  target: VoiceprintTarget;
  connection: ClientConfig;
  policy: MatchPolicy;
  consentVersion: string;
  asrEnabled: boolean;
}

export function voiceprintAsrEnabled(env: Env) {
  const asr = env.VOICEPRINT_ASR_ENABLED?.trim() || 'false';
  if (asr !== 'true' && asr !== 'false') throw new Error('INVALID_CONFIG:VOICEPRINT_ASR_ENABLED');
  return asr === 'true';
}

export function loadVoiceprintConfig(env: Env, role: Role = 'api-server'): VoiceprintConfig | undefined {
  const asrEnabled = voiceprintAsrEnabled(env);
  if (role === 'worker' && !asrEnabled) return;
  const base = env.VOICEPRINT_BASE_URL?.trim();
  if (!base && !asrEnabled) return;
  const url = URL.parse(base ?? ''), token = env.VOICEPRINT_API_TOKEN?.trim();
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('INVALID_CONFIG:VOICEPRINT_BASE_URL');
  }
  if (!token || !/^[!-~]+$/u.test(token)) throw new Error('INVALID_CONFIG:VOICEPRINT_API_TOKEN');
  const score = (name: string) => {
    const value = env[name]?.trim();
    if (!value || !Number.isFinite(Number(value)) || Number(value) < 0 || Number(value) > 1) {
      throw new Error(`INVALID_CONFIG:${name}`);
    }
    return Number(value);
  };
  const consentVersion = env.VOICEPRINT_CONSENT_VERSION?.trim() || 'v1';
  if (!/^[A-Za-z0-9._-]{1,64}$/u.test(consentVersion)) throw new Error('INVALID_CONFIG:VOICEPRINT_CONSENT_VERSION');
  return {
    url: url.origin, token, consentVersion, asrEnabled,
    target: voiceprintTarget(env), connection: voiceprintConnection(env),
    policy: { threshold: score('VOICEPRINT_THRESHOLD'), margin: score('VOICEPRINT_MARGIN') },
  };
}
