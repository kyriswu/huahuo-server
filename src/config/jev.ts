import type { Env } from './config.js';

export const maxTokenBudget = 1_000_000_000;

export interface JevConfig {
  apiKey: string;
  model: string;
  scope: string;
  revision: number;
  rps: number;
  principalRps?: number;
  tps: number;
  concurrency: number;
  headroom: number;
  timeoutMs: number;
  maxQueued: number;
}

export function loadJevConfig(env: Env): JevConfig | undefined {
  const invalid = (key: string): never => { throw new Error('INVALID_CONFIG:' + key); };
  const read = (key: string) => env[key]?.trim() || '';
  if (!read('TYPESAFE_API_KEY') && !read('JEV_QUOTA_SCOPE')) return;
  const number = (key: string, min: number, max: number, fallback?: number) => {
    const value = read(key) ? Number(read(key)) : fallback;
    return value !== undefined && Number.isSafeInteger(value) && value >= min && value <= max ? value : invalid(key);
  };
  const apiKey = read('TYPESAFE_API_KEY'), scope = read('JEV_QUOTA_SCOPE'), model = read('JEV_MODEL');
  if (!/^[!-~]+$/.test(apiKey)) invalid('TYPESAFE_API_KEY');
  if (!/^[a-zA-Z0-9_.-]{1,80}$/.test(scope)) invalid('JEV_QUOTA_SCOPE');
  if (!/^jev-\d+\.\d+\.\d+$/.test(model)) invalid('JEV_MODEL');
  const headroom = Number(read('JEV_QUOTA_HEADROOM') || '0.2');
  if (!(headroom >= 0 && headroom < 1)) invalid('JEV_QUOTA_HEADROOM');
  const rps = Number(read('JEV_RPS_LIMIT'));
  if (!(rps >= 0.001 && rps <= 10_000)) invalid('JEV_RPS_LIMIT');
  const tps = number('JEV_TPS_LIMIT', 1, maxTokenBudget);
  if (tps * (1 - headroom) < 1) invalid('JEV_TPS_LIMIT');
  return Object.freeze({
    apiKey, scope, model, headroom,
    revision: number('JEV_QUOTA_REVISION', 1, 1_000_000_000, 1),
    rps, tps,
    principalRps: read('JEV_PRINCIPAL_RPS') ? number('JEV_PRINCIPAL_RPS', 1, 10_000) : undefined,
    concurrency: number('JEV_MAX_IN_FLIGHT', 1, 1000),
    timeoutMs: number('JEV_TIMEOUT_MS', 100, 120_000, 10_000),
    maxQueued: number('JEV_MAX_QUEUED', 0, 1000, 64),
  });
}
