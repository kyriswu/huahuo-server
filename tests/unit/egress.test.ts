import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadEgress, validateEgress } from '../../src/config/egress.js';
import { publicProxyForUrl } from '../../src/integrations/egress.js';
import { ServiceHttpClient } from '../../src/integrations/http-client.js';

const cluster = {
  KUBERNETES_SERVICE_HOST: '10.0.0.1',
  HTTPS_PROXY: 'http://proxy.example:3128',
  NODE_USE_ENV_PROXY: '1',
  NO_PROXY: 'localhost,127.0.0.1,.svc,.cluster.local,huahuo-api,huahuo-agent,embedding-vpc-test.example',
};

describe('cluster egress', () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    ['HTTPS_PROXY', ''], ['HTTPS_PROXY', 'http://user:secret@proxy.example'],
    ['HTTPS_PROXY', 'http://proxy.example/path'], ['NODE_USE_ENV_PROXY', '0'],
    ['NO_PROXY', '*'], ['https_proxy', 'http://other.example'], ['HTTP_PROXY', 'http://other.example'],
  ])('rejects unsafe %s before startup', (key, value) => {
    expect(() => loadEgress({ ...cluster, [key]: value })).toThrow('INVALID_CONFIG:' + key);
  });

  it('keeps local development direct and validates the optional download pool', () => {
    expect(loadEgress({}).proxy).toBeUndefined();
    expect(() => loadEgress({ WORKER_DOWNLOAD_HTTPS_PROXY: 'file:///wrong' })).toThrow('INVALID_CONFIG:WORKER_DOWNLOAD_HTTPS_PROXY');
  });

  it('rejects a proxied VPC destination and a public target excluded by NO_PROXY', async () => {
    for (const [key, value] of Object.entries(cluster)) vi.stubEnv(key, value);
    vi.stubEnv('RAG_EMBEDDING_BASE_URL', 'https://embedding-vpc-test.example/api/v1');
    validateEgress('worker', process.env);
    expect(publicProxyForUrl('https://api.justoneapi.com')).toBe(cluster.HTTPS_PROXY);
    vi.stubEnv('NO_PROXY', 'api.justoneapi.com');
    expect(() => validateEgress('api-server', process.env)).toThrow('INVALID_CONFIG:NO_PROXY');
    const fetchImpl = vi.fn<typeof fetch>();
    const client = new ServiceHttpClient({ publicEndpoint: true, fetchImpl });
    await expect(client.request('https://api.justoneapi.com', {}, { timeoutMs: 1000 }, async () => null))
      .rejects.toThrow('PUBLIC_PROXY_REQUIRED');
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
