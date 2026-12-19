import { createHash } from 'node:crypto';
import type { AckNodePoolMaxSize } from '../integrations/funasr-compute/ack-node-pool.js';

export interface DocumentAckEndpoint {
  nodeId: string;
  baseUrl: string;
}

export interface DocumentAckConfig {
  queueId: string;
  regionId: string;
  clusterId: string;
  nodePoolId: string;
  endpoints: readonly [DocumentAckEndpoint, DocumentAckEndpoint, ...DocumentAckEndpoint[]];
  maxNodes: AckNodePoolMaxSize;
  concurrency: number;
  idleSeconds: number;
  startupSeconds: number;
  startupEstimateMs: number;
  minimumSavingsMs: number;
}

export function documentAckOrigin(value: string): string {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash
    || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)?\.[a-z0-9-]+\.svc(?:\.cluster\.local)?$/u.test(url.hostname)) {
    throw new Error('INVALID_CONFIG:PROCESSING_NODE_DOCUMENT_ACK_ENDPOINTS');
  }
  return url.origin;
}

export function loadDocumentAckConfig(env: Readonly<Record<string, string | undefined>>): DocumentAckConfig | undefined {
  const prefix = 'PROCESSING_NODE_DOCUMENT_ACK_';
  const get = (key: string) => env[prefix + key]?.trim() ?? '';
  const invalid = (key: string): never => { throw new Error('INVALID_CONFIG:' + prefix + key); };
  const enabled = get('ENABLED') || 'false';
  if (enabled === 'false') return;
  if (enabled !== 'true') return invalid('ENABLED');
  if (env.APP_ENV !== 'test') throw new Error('INVALID_CONFIG:APP_ENV');

  const checked = (key: string, pattern: RegExp) => {
    const value = get(key);
    return pattern.test(value) ? value : invalid(key);
  };
  const number = (key: string, fallback: number, min: number, max: number) => {
    const raw = get(key);
    const value = raw ? Number(raw) : fallback;
    return (!raw || /^\d+$/u.test(raw)) && Number.isSafeInteger(value) && value >= min && value <= max ? value : invalid(key);
  };
  const regionId = checked('REGION_ID', /^[a-z]{2,8}(?:-[a-z0-9]+)+$/u);
  const clusterId = checked('CLUSTER_ID', /^c[a-z0-9]{8,63}$/u);
  const nodePoolId = checked('POOL_ID', /^np[a-z0-9]{8,62}$/u);
  const endpointId = (identity: string) => {
    const hash = createHash('sha256').update(JSON.stringify(['document-ack', regionId, clusterId, identity])).digest('hex');
    return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-8${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
  };
  const endpointName = (origin: string) => new URL(origin).hostname.replace(/\.cluster\.local$/u, '');
  const urls = get('ENDPOINTS').split(',');
  if (urls.length < 2 || urls.length > 5) return invalid('ENDPOINTS');
  const endpoint = (url: string) => {
    const baseUrl = documentAckOrigin(url.trim());
    return { nodeId: endpointId(endpointName(baseUrl)), baseUrl };
  };
  let parsed: DocumentAckEndpoint[];
  try { parsed = urls.map(endpoint); } catch { return invalid('ENDPOINTS'); }
  const [first, second, ...rest] = parsed;
  if (!first || !second || new Set(parsed.map(item => item.nodeId)).size !== urls.length) return invalid('ENDPOINTS');
  const endpoints: DocumentAckConfig['endpoints'] = [first, second, ...rest];

  const startupSeconds = number('STARTUP_SECONDS', 900, 10, 3600);
  const startupEstimateMs = number('NODE_STARTUP_ESTIMATE_SECONDS', 180, 10, 3600) * 1000;
  if (startupEstimateMs > startupSeconds * 1000) return invalid('NODE_STARTUP_ESTIMATE_SECONDS');
  return {
    queueId: endpointId('queue'), regionId, clusterId, nodePoolId, endpoints, maxNodes: endpoints.length as AckNodePoolMaxSize,
    startupSeconds, startupEstimateMs,
    concurrency: number('CONCURRENCY', 2, 1, 16), idleSeconds: number('IDLE_SECONDS', 300, 1, 3600),
    minimumSavingsMs: number('ELASTIC_MIN_SAVINGS_SECONDS', 30, 1, 3600) * 1000,
  };
}
