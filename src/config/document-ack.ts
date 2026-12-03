import { createHash } from 'node:crypto';

export interface DocumentAckConfig {
  nodeId: string;
  regionId: string;
  clusterId: string;
  nodePoolId: string;
  baseUrl: string;
  concurrency: number;
  idleSeconds: number;
  startupSeconds: number;
}

export function documentAckOrigin(value: string): string {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash
    || !/^[a-z0-9-]+\.[a-z0-9-]+\.svc(?:\.cluster\.local)?$/u.test(url.hostname)) {
    throw new Error('INVALID_CONFIG:PROCESSING_NODE_DOCUMENT_ACK_BASE_URL');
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
  const nodePoolId = checked('NODE_POOL_ID', /^np[a-z0-9]{8,62}$/u);
  let baseUrl: string;
  try { baseUrl = documentAckOrigin(get('BASE_URL')); } catch { return invalid('BASE_URL'); }
  const id = createHash('sha256').update(JSON.stringify(['document-ack', regionId, clusterId, nodePoolId])).digest('hex');
  const nodeId = `${id.slice(0, 8)}-${id.slice(8, 12)}-8${id.slice(13, 16)}-8${id.slice(17, 20)}-${id.slice(20, 32)}`;
  return { nodeId, regionId, clusterId, nodePoolId, baseUrl,
    concurrency: number('CONCURRENCY', 2, 1, 16), idleSeconds: number('IDLE_SECONDS', 300, 1, 3600),
    startupSeconds: number('STARTUP_SECONDS', 900, 10, 3600) };
}
