import type { Env } from './config.js';

export interface JevConfig {
  apiKey: string;
  model: string;
  timeoutMs: number;
}

export function loadJevConfig(env: Env): JevConfig | undefined {
  const apiKey = env.TYPESAFE_API_KEY?.trim();
  if (!apiKey) return;
  const model = env.JEV_MODEL?.trim() ?? '';
  const timeoutMs = Number(env.JEV_TIMEOUT_MS?.trim() || '10000');
  if (!/^[!-~]+$/.test(apiKey)) throw new Error('INVALID_CONFIG:TYPESAFE_API_KEY');
  if (!/^jev-\d+\.\d+\.\d+$/.test(model)) throw new Error('INVALID_CONFIG:JEV_MODEL');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 120_000)
    throw new Error('INVALID_CONFIG:JEV_TIMEOUT_MS');
  return Object.freeze({ apiKey, model, timeoutMs });
}
