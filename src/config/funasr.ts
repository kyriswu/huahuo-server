import { ackCpuCompute, loadFunAsrComputeConfig, readCallbackOrigin, type FunAsrComputeConfig } from '../integrations/funasr-compute/config.js';
import type { AppConfig, Env, Role } from './config.js';
import { loadTianlaiConfig, type TianlaiConfig } from './tianlai.js';

export type FunAsrWorkflowConfig =
  | { role: 'api-server'; callbackSecret: string; taskCredits: number }
  | { role: 'worker'; compute: Exclude<FunAsrComputeConfig, { provider: 'disabled' }>; callbackOrigin: string;
      apiToken: string; callbackWaitMs: number; taskTimeoutMs: number; computeWaitMs: number;
      uploadTimeoutMs: number; idleMs: number; ackFallbackIdleMs?: number; maxComputePods?: number; worldMaxWaitMs?: number; tianlai?: TianlaiConfig };

export const funAsrCallbackBodyLimit = 16 * 1024 * 1024;

export function loadFunAsrWorkflowConfig(role: Role, env: Env, billingMode: AppConfig['billingMode']): FunAsrWorkflowConfig | undefined {
  if (role !== 'api-server' && role !== 'worker') return;
  const providerKey = 'FUNASR_COMPUTE_PROVIDER';
  const provider = env[providerKey]?.trim() || 'disabled';
  if (provider === 'disabled') return;
  const invalid = (key: string): never => { throw new Error('INVALID_CONFIG:' + key); };
  if (provider !== 'fixed' && provider !== 'acs' && provider !== 'ack-cpu') return invalid(providerKey);
  if (provider === 'ack-cpu') {
    if (env.APP_ENV !== 'test') return invalid('APP_ENV');
    if (env.FUNASR_ACK_SCALING_ENABLED?.trim() !== 'true') return invalid('FUNASR_ACK_SCALING_ENABLED');
  }
  const integer = (key: string, fallback: number, min: number, max: number) => {
    const raw = env[key]?.trim();
    const value = raw ? Number(raw) : fallback;
    return (!raw || /^\d+$/u.test(raw)) && Number.isSafeInteger(value) && value >= min && value <= max ? value : invalid(key);
  };
  if (role === 'api-server') {
    const key = 'FUNASR_CALLBACK_SECRET';
    const callbackSecret = env[key];
    if (!callbackSecret || callbackSecret.length < 32 || /[\r\n]/u.test(callbackSecret)) return invalid(key);
    const taskCredits = integer('FUNASR_TASK_CREDITS', 0, 0, 1_000_000);
    if (taskCredits && billingMode === 'disabled') return invalid('FUNASR_TASK_CREDITS');
    return { role, callbackSecret, taskCredits };
  }
  const originKey = 'FUNASR_COMPUTE_CALLBACK_ORIGIN';
  const callbackOrigin = readCallbackOrigin(env[originKey]?.trim() ?? '', originKey);
  const tokenKey = 'FUNASR_API_TOKEN';
  const apiToken = env[tokenKey];
  if (!apiToken || !/^[\x21-\x7e]+$/u.test(apiToken)) return invalid(tokenKey);
  const compute = loadFunAsrComputeConfig(env);
  if (compute.provider === 'disabled') return invalid(providerKey);
  if (ackCpuCompute(compute)) {
    if (!env.ALIYUN_RAM_ACCESS_KEY_ID?.trim()) return invalid('ALIYUN_RAM_ACCESS_KEY_ID');
    if (!env.ALIYUN_RAM_ACCESS_KEY_SECRET?.trim()) return invalid('ALIYUN_RAM_ACCESS_KEY_SECRET');
  }
  const uploadTimeoutMs = integer('FUNASR_UPLOAD_TIMEOUT_MS', 120_000, 1000, 900_000);
  const callbackWaitMs = integer('FUNASR_CALLBACK_WAIT_MS', 120_000, 1000, 3_600_000);
  const legacyBatch = compute.provider === 'acs' ? compute.options.legacyBatch : undefined;
  const legacyBatches = legacyBatch ? Math.ceil(legacyBatch.candidates.length / legacyBatch.batchSize) : 0;
  const acsPoolLimit = env.FUNASR_COMPUTE_MAX_PODS?.trim();
  if (compute.provider === 'acs' && compute.options.cpuImage && !acsPoolLimit) invalid('FUNASR_COMPUTE_MAX_PODS');
  return { role, compute, callbackOrigin, apiToken, uploadTimeoutMs, callbackWaitMs,
    tianlai: loadTianlaiConfig(env, compute.provider === 'acs' && Boolean(acsPoolLimit)),
    // Leaving it unset keeps older Workers compatible during the rollout.
    ...(compute.provider === 'acs' && acsPoolLimit && {
      maxComputePods: integer('FUNASR_COMPUTE_MAX_PODS', 1, 1, 5),
    }),
    ...(env.WORLD_ENABLED==='true' && env.WORLD_REMOTE_ENABLED==='true' && {
      worldMaxWaitMs: integer('WORLD_ASR_MAX_WAIT_MS',43_200_000,0,2_147_483_647),
    }),
    taskTimeoutMs: integer('FUNASR_TASK_TIMEOUT_MS', 1_800_000, uploadTimeoutMs + callbackWaitMs + 1000, 43_200_000),
    computeWaitMs: compute.provider === 'acs'
      ? Math.max(Math.ceil(compute.options.candidates.length / compute.options.batchSize)
        + Number(Boolean(compute.options.cpuImage)), legacyBatches)
        * (compute.options.startupTimeoutSeconds + 60) * 1000
      : 120_000,
    ...(compute.provider === 'acs' && compute.ackFallback && { ackFallbackIdleMs: 300_000 }),
    idleMs: compute.provider === 'ack-cpu'
      ? integer('FUNASR_IDLE_MS', 300_000, 1000, 3_600_000)
      : integer('FUNASR_IDLE_MS', 10_000, 1000, 600_000),
  };
}
