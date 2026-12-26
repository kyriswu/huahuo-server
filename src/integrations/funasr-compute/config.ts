import { isIP } from 'node:net';
import type { AckEndpointMode } from './ack-node-pool.js';
import type { KubernetesConnection } from './kubernetes.js';
import { defaultAcsGpuHostResources, maxAcsGpuHardwareCandidates, type AcsFunAsrOptions, type AcsGpuCandidate } from './types.js';

type Environment = Readonly<Record<string, string | undefined>>;

export interface AckCpuComputeConfig {
  provider: 'ack-cpu';
  baseUrl: string;
  regionId: string;
  clusterId: string;
  nodePoolId: string;
  startupTimeoutMs: number;
  submissionConcurrency?: number;
  endpointMode?: AckEndpointMode;
  callbackOrigin?: string;
}

export type FunAsrComputeConfig =
  | { provider: 'disabled' }
  | { provider: 'fixed'; baseUrl: string }
  | AckCpuComputeConfig
  | { provider: 'acs'; connection: KubernetesConnection; options: AcsFunAsrOptions; ackFallback?: AckCpuComputeConfig };

export function ackCpuCompute(config: FunAsrComputeConfig | undefined): AckCpuComputeConfig | undefined {
  if (config?.provider === 'ack-cpu') return config;
  if (config?.provider === 'acs') return config.ackFallback;
}

const DEFAULT_CANDIDATES = [
  { model: 'A10', zone: 'cn-beijing-i', driver: '580.95.05-open', qos: 'best-effort' },
  { model: 'G28Ti', zone: 'cn-beijing-h', driver: '580.95.05-open', qos: 'best-effort' },
  { model: 'G49E', zone: 'cn-beijing-l', driver: '580.95.05-open' },
  { model: 'A10', zone: 'cn-beijing-i', driver: '580.95.05-open' },
  { model: 'G28Ti', zone: 'cn-beijing-i', driver: '580.95.05-open' },
  { model: 'G59', zone: 'cn-beijing-l', driver: '580.95.05-open' },
  { model: 'L20', zone: 'cn-beijing-l', driver: '580.95.05-open' },
  { model: 'L20N', zone: 'cn-beijing-i', driver: '580.95.05-open' },
] as const;
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const LABEL_VALUE = /^[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,61}[A-Za-z0-9])?$/u;

function invalid(key: string): never {
  throw new Error(`INVALID_CONFIG:${key}`);
}

function readOrigin(raw: string, key: string, httpsOnly = false): string {
  if (!/^https?:\/\//u.test(raw) || /[\\\s?#]/u.test(raw)) invalid(key);
  try {
    const url = new URL(raw);
    if (url.username || url.password || url.pathname !== '/' || (httpsOnly && url.protocol !== 'https:')) invalid(key);
    return url.origin;
  } catch { return invalid(key); }
}

function secretName(value: string, key: string): string {
  if (value.length > 253 || !value.split('.').every(label => DNS_LABEL.test(label))) invalid(key);
  return value;
}

export function readCallbackOrigin(raw: string, key: string): string {
  const origin = readOrigin(raw, key);
  const { hostname, port } = new URL(origin);
  if (port === '0' || (!hostname.startsWith('[') && !hostname.split('.').every(label => DNS_LABEL.test(label)))) {
    invalid(key);
  }
  return origin;
}

function isPrivateCidr(cidr: string): boolean {
  const match = /^([^/]+)\/(\d{1,3})$/u.exec(cidr);
  if (!match?.[1]) return false;
  const ip = match[1];
  const prefix = Number(match[2]);
  const version = isIP(ip);
  if (version === 6) return /^f[cd]/iu.test(ip) && prefix >= 7 && prefix <= 128;
  if (version !== 4 || prefix > 32) return false;
  if (ip.startsWith('10.')) return prefix >= 8;
  if (/^172\.(?:1[6-9]|2\d|3[01])\./u.test(ip)) return prefix >= 12;
  return ip.startsWith('192.168.') && prefix >= 16;
}

function readCandidateResources(raw: unknown, key: string) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) invalid(key);
  const { cpu, memoryGiB, ...extra } = raw as Record<string, unknown>;
  if (Object.keys(extra).length > 0 ||
    typeof cpu !== 'number' || !Number.isSafeInteger(cpu) || cpu < 1 ||
    typeof memoryGiB !== 'number' || !Number.isSafeInteger(memoryGiB) || memoryGiB < 1) invalid(key);
  return { cpu, memoryGiB };
}

function readCandidateInference(raw: unknown, cpu: number, key: string): NonNullable<AcsGpuCandidate['inference']> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) invalid(key);
  const { workers, cpuThreads, nanoBatchSize, ...extra } = raw as Record<string, unknown>;
  if (Object.keys(extra).length > 0 ||
      typeof workers !== 'number' || !Number.isInteger(workers) || workers < 1 || workers > 2 ||
      typeof cpuThreads !== 'number' || !Number.isInteger(cpuThreads) || cpuThreads < 1 ||
      workers * cpuThreads > cpu ||
      (nanoBatchSize !== undefined && (typeof nanoBatchSize !== 'number' ||
        !Number.isInteger(nanoBatchSize) || nanoBatchSize < 1 || nanoBatchSize > 32))) invalid(key);
  return { workers, cpuThreads, ...(nanoBatchSize === undefined ? {} : { nanoBatchSize }) };
}

const candidateConfigKey = 'FUNASR_COMPUTE_CANDIDATES_JSON';

function candidateHardware({ model, zone, resources }: AcsGpuCandidate): string {
  const { cpu, memoryGiB } = resources ?? defaultAcsGpuHostResources;
  return `${model}:${zone}:${cpu}:${memoryGiB}`;
}

function readCandidates(raw: string | undefined): AcsFunAsrOptions['candidates'] {
  if (raw === undefined) return DEFAULT_CANDIDATES.map(candidate => ({ ...candidate }));
  const key = candidateConfigKey;
  let items: unknown;
  try { items = JSON.parse(raw) as unknown; }
  catch { return invalid(key); }
  if (!Array.isArray(items) || items.length < 1 || items.length > 2 * maxAcsGpuHardwareCandidates) invalid(key);
  const seen = new Set<string>();
  return (items as unknown[]).map(item => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) invalid(key);
    const { model, zone, driver, qos, resources: hostResources, inference: rawInference, ...extra } = item as Record<string, unknown>;
    if (Object.keys(extra).length > 0 ||
      typeof model !== 'string' || !LABEL_VALUE.test(model) ||
      typeof zone !== 'string' || !DNS_LABEL.test(zone) ||
      typeof driver !== 'string' || !LABEL_VALUE.test(driver) ||
      (qos !== undefined && qos !== 'default' && qos !== 'best-effort')) invalid(key);
    const resources = hostResources === undefined ? undefined : readCandidateResources(hostResources, key);
    const inference = rawInference === undefined ? undefined : readCandidateInference(rawInference, (resources ?? defaultAcsGpuHostResources).cpu, key);
    const identity = `${candidateHardware({ model, zone, driver, resources })}:${qos ?? 'default'}`;
    if (seen.has(identity)) invalid(key);
    seen.add(identity);
    return { model, zone, driver, ...(qos === undefined ? {} : { qos }), ...(resources ? { resources } : {}),
      ...(inference ? { inference } : {}) };
  });
}

function prioritizeBestEffort(candidates: readonly AcsGpuCandidate[]) {
  const hardware = new Map<string, AcsGpuCandidate[]>();
  for (const candidate of candidates) {
    const key = candidateHardware(candidate);
    const variants = hardware.get(key);
    if (variants) variants.push(candidate);
    else hardware.set(key, [candidate]);
  }
  if (hardware.size > maxAcsGpuHardwareCandidates) invalid(candidateConfigKey);
  return {
    candidates: (['best-effort', 'default'] as const).flatMap(qos => [...hardware.values()].map(variants => ({
      ...(variants.find(candidate => (candidate.qos ?? 'default') === qos) ?? variants[0]!), qos,
    }))),
    batchSize: hardware.size,
  };
}

/** Loading configuration checks runtime inputs but does not access the network or credential files. */
export function loadFunAsrComputeConfig(env: Environment = process.env): FunAsrComputeConfig {
  const optional = (key: string) => env[key]?.trim() || undefined;
  const required = (key: string) => optional(key) ?? invalid(key);
  const integer = (key: string, fallback: number, min: number, max: number) => {
    const raw = optional(key);
    const value = raw === undefined ? fallback : Number(raw);
    if ((raw !== undefined && !/^\d+$/u.test(raw)) || !Number.isSafeInteger(value) || value < min || value > max) invalid(key);
    return value;
  };
  const provider = optional('FUNASR_COMPUTE_PROVIDER') ?? 'disabled';
  if (provider === 'disabled') return { provider };
  if (provider === 'fixed') {
    const key = 'FUNASR_COMPUTE_FIXED_BASE_URL';
    return { provider, baseUrl: readOrigin(required(key), key) };
  }
  const readAckCpu = (): AckCpuComputeConfig => {
    if (env.APP_ENV !== 'test') invalid('APP_ENV');
    if (optional('FUNASR_ACK_SCALING_ENABLED') !== 'true') invalid('FUNASR_ACK_SCALING_ENABLED');
    const identifier = (key: string, format: RegExp) => {
      const value = required(key);
      return format.test(value) ? value : invalid(key);
    };
    const baseUrlKey = 'FUNASR_ACK_BASE_URL';
    const concurrencyKey = 'FUNASR_ACK_SUBMISSION_CONCURRENCY';
    const endpointModeKey = 'FUNASR_ACK_ENDPOINT_MODE';
    const endpointMode = optional(endpointModeKey);
    if (endpointMode !== undefined && endpointMode !== 'public' && endpointMode !== 'vpc') invalid(endpointModeKey);
    return { provider: 'ack-cpu', baseUrl: readOrigin(required(baseUrlKey), baseUrlKey),
      regionId: identifier('FUNASR_ACK_REGION_ID', /^[a-z]{2,8}(?:-[a-z0-9]+)+$/u),
      clusterId: identifier('FUNASR_ACK_CLUSTER_ID', /^c[a-z0-9]{8,63}$/u),
      nodePoolId: identifier('FUNASR_ACK_NODE_POOL_ID', /^np[a-z0-9]{8,62}$/u),
      startupTimeoutMs: integer('FUNASR_COMPUTE_STARTUP_TIMEOUT_SECONDS', 600, 1, 3600) * 1000,
      ...(endpointMode && { endpointMode }),
      ...(optional(concurrencyKey) && { submissionConcurrency: integer(concurrencyKey, 1, 1, 32) }),
    };
  };
  if (provider === 'ack-cpu') return readAckCpu();
  if (provider !== 'acs') return invalid('FUNASR_COMPUTE_PROVIDER');
  const fallback = optional('FUNASR_COMPUTE_FALLBACK');
  if (fallback && fallback !== 'ack-cpu') invalid('FUNASR_COMPUTE_FALLBACK');
  const ackCallbackKey = 'FUNASR_ACK_CALLBACK_ORIGIN';
  const ackFallback = fallback ? { ...readAckCpu(), callbackOrigin: readCallbackOrigin(required(ackCallbackKey), ackCallbackKey) } : undefined;

  const tokenFile = optional('FUNASR_COMPUTE_KUBE_TOKEN_FILE');
  const clientCertificateFile = optional('FUNASR_COMPUTE_KUBE_CLIENT_CERTIFICATE_FILE');
  const clientKeyFile = optional('FUNASR_COMPUTE_KUBE_CLIENT_KEY_FILE');
  if (tokenFile && (clientCertificateFile || clientKeyFile)) invalid('FUNASR_COMPUTE_KUBE_TOKEN_FILE');
  if (Boolean(clientCertificateFile) !== Boolean(clientKeyFile)) {
    invalid(clientCertificateFile ? 'FUNASR_COMPUTE_KUBE_CLIENT_KEY_FILE' : 'FUNASR_COMPUTE_KUBE_CLIENT_CERTIFICATE_FILE');
  }
  if (!tokenFile && !clientCertificateFile) invalid('FUNASR_COMPUTE_KUBE_TOKEN_FILE');

  const apiUrlKey = 'FUNASR_COMPUTE_KUBE_API_URL';
  const namespaceKey = 'FUNASR_COMPUTE_NAMESPACE';
  const namespace = required(namespaceKey);
  if (!DNS_LABEL.test(namespace)) invalid(namespaceKey);
  const callbackOriginKey = 'FUNASR_COMPUTE_CALLBACK_ORIGIN';
  const callbackOrigin = optional(callbackOriginKey);
  const imageKey = 'FUNASR_COMPUTE_IMAGE';
  const image = required(imageKey);
  const pinnedImage = /^[A-Za-z0-9][A-Za-z0-9._:/-]*@sha256:[a-f0-9]{64}$/u;
  if (!pinnedImage.test(image)) invalid(imageKey);
  const cpuImageKey = 'FUNASR_COMPUTE_CPU_IMAGE';
  const cpuImage = optional(cpuImageKey);
  if (cpuImage && !pinnedImage.test(cpuImage)) invalid(cpuImageKey);
  const apiSecretKey = 'FUNASR_COMPUTE_API_SECRET_NAME';
  const imagePullSecretKey = 'FUNASR_COMPUTE_IMAGE_PULL_SECRET_NAME';
  const cidrKey = 'FUNASR_COMPUTE_POD_CIDRS';
  const podCidrs = required(cidrKey).split(',').map(cidr => cidr.trim());
  if (!podCidrs.every(isPrivateCidr)) invalid(cidrKey);

  const startupTimeoutSeconds = integer('FUNASR_COMPUTE_STARTUP_TIMEOUT_SECONDS', 600, 1, 3600);
  const lifetimeSeconds = integer('FUNASR_COMPUTE_LIFETIME_SECONDS', 3600, startupTimeoutSeconds + 1, 86400);
  const gpuWorkersKey = 'FUNASR_COMPUTE_GPU_WORKERS';
  const gpuWorkersMode = optional(gpuWorkersKey);
  const gpuWorkerLimit = gpuWorkersMode && gpuWorkersMode !== 'auto' ? integer(gpuWorkersKey, 1, 1, 64) : undefined;
  const candidates = readCandidates(optional(candidateConfigKey));
  const legacyBatchSize = integer('FUNASR_COMPUTE_BATCH_SIZE', 3, 1, 8);
  return {
    provider,
    ...(ackFallback && { ackFallback }),
    connection: {
      apiUrl: readOrigin(required(apiUrlKey), apiUrlKey, true),
      caFile: required('FUNASR_COMPUTE_KUBE_CA_FILE'),
      ...(tokenFile ? { tokenFile } : { clientCertificateFile, clientKeyFile }),
      requestTimeoutMs: integer('FUNASR_COMPUTE_KUBE_REQUEST_TIMEOUT_MS', 10000, 1, 60000),
    },
    options: {
      namespace,
      ...(env.APP_ENV && { environment: env.APP_ENV }),
      image,
      ...(cpuImage && { cpuImage }),
      gpuScheduleTimeoutSeconds: integer('FUNASR_COMPUTE_GPU_SCHEDULE_TIMEOUT_SECONDS',
        Math.min(45, startupTimeoutSeconds), 1, startupTimeoutSeconds),
      apiSecretName: secretName(required(apiSecretKey), apiSecretKey),
      imagePullSecretName: secretName(required(imagePullSecretKey), imagePullSecretKey),
      ...(callbackOrigin ? { callbackOrigin: readCallbackOrigin(callbackOrigin, callbackOriginKey) } : {}),
      podCidrs,
      ...prioritizeBestEffort(candidates),
      ...(candidates.length <= 8 && { legacyBatch: { candidates, batchSize: legacyBatchSize } }),
      ...(gpuWorkerLimit !== undefined && { gpuWorkerLimit }),
      startupTimeoutSeconds,
      lifetimeSeconds,
    },
  };
}
