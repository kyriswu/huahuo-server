import type { ClientConfig } from '@zilliz/milvus2-sdk-node';
import type { MatchPolicy } from '../integrations/voiceprint/client.js';
import { voiceprintConnection } from '../integrations/voiceprint/connection.js';
import { voiceprintTarget, type VoiceprintTarget } from '../integrations/voiceprint/schema.js';
import type { Env } from './config.js';
import { DEFAULT_VOICEPRINT_DISPATCH_CONCURRENCY, MAX_VOICEPRINT_DISPATCH_CONCURRENCY } from '../modules/tasks/task-policy.js';

export interface VoiceprintConfig {
  url: string;
  token: string;
  target: VoiceprintTarget;
  connection: ClientConfig;
  policy: MatchPolicy;
  consentVersion: string;
  asrEnabled: boolean;
  enrollmentWeight: number;
  dispatchConcurrency: number;
}

export function voiceprintAsrEnabled(env: Env) {
  const asr = env.VOICEPRINT_ASR_ENABLED?.trim() || 'false';
  if (asr !== 'true' && asr !== 'false') throw new Error('INVALID_CONFIG:VOICEPRINT_ASR_ENABLED');
  return asr === 'true';
}

export function loadVoiceprintConfig(env: Env): VoiceprintConfig | undefined {
  const asrEnabled = voiceprintAsrEnabled(env);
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
  const integer = (name: string, fallback: number, maximum = 32) => {
    const value = Number(env[name]?.trim() || fallback);
    if (!Number.isInteger(value) || value < 1 || value > maximum) throw new Error(`INVALID_CONFIG:${name}`);
    return value;
  };
  return {
    enrollmentWeight: integer('VOICEPRINT_ENROLLMENT_WEIGHT', 4),
    dispatchConcurrency: integer('VOICEPRINT_DISPATCH_CONCURRENCY', DEFAULT_VOICEPRINT_DISPATCH_CONCURRENCY, MAX_VOICEPRINT_DISPATCH_CONCURRENCY),
    url: url.origin, token, consentVersion, asrEnabled,
    target: voiceprintTarget(env), connection: voiceprintConnection(env),
    policy: { threshold: score('VOICEPRINT_THRESHOLD'), margin: score('VOICEPRINT_MARGIN') },
  };
}
