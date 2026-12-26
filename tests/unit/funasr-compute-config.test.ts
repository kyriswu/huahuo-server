import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFunAsrCompute, loadFunAsrComputeConfig } from '../../src/integrations/funasr-compute/index.js';
import { FixedFunAsrCompute } from '../../src/integrations/funasr-compute/fixed.js';
import { checkFunAsrReady, checkNanoReady, readFunAsrCpuCapacity } from '../../src/integrations/funasr-compute/health.js';
import { loadFunAsrWorkflowConfig } from '../../src/config/funasr.js';
import { loadConfig } from '../../src/config/config.js';
import { env } from '../helpers.js';

const ackEnvironment = {
  APP_ENV: 'test', FUNASR_COMPUTE_PROVIDER: 'ack-cpu', FUNASR_ACK_SCALING_ENABLED: 'true',
  FUNASR_ACK_REGION_ID: 'cn-beijing', FUNASR_ACK_CLUSTER_ID: 'c0123456789abcdef', FUNASR_ACK_NODE_POOL_ID: 'np0123456789abcdef',
  FUNASR_ACK_BASE_URL: 'http://funasr-cpu.test:8000', FUNASR_COMPUTE_CALLBACK_ORIGIN: 'https://api.test',
  FUNASR_API_TOKEN: 'test-token', ALIYUN_RAM_ACCESS_KEY_ID: 'fixture-ram-id', ALIYUN_RAM_ACCESS_KEY_SECRET: 'fixture-ram-secret',
};

const acsEnvironment = {
  FUNASR_COMPUTE_PROVIDER: 'acs',
  FUNASR_COMPUTE_IMAGE: 'registry.example/nano@sha256:' + '1'.repeat(64),
  FUNASR_COMPUTE_KUBE_API_URL: 'https://kube.example.test:6443',
  FUNASR_COMPUTE_KUBE_CA_FILE: '/run/kube/ca.crt',
  FUNASR_COMPUTE_KUBE_TOKEN_FILE: '/run/kube/token',
  FUNASR_COMPUTE_NAMESPACE: 'funasr',
  FUNASR_COMPUTE_API_SECRET_NAME: 'funasr-api',
  FUNASR_COMPUTE_IMAGE_PULL_SECRET_NAME: 'funasr-registry',
  FUNASR_COMPUTE_POD_CIDRS: '172.16.0.0/16, 10.2.0.0/24',
};

afterEach(() => vi.unstubAllGlobals());

describe('FunASR compute configuration', () => {
  const separatePools = {
    ...env, ...ackEnvironment, PROCESSING_NODE_DOCUMENT_ACK_ENABLED: 'true',
    PROCESSING_NODE_DOCUMENT_ACK_REGION_ID: ackEnvironment.FUNASR_ACK_REGION_ID,
    PROCESSING_NODE_DOCUMENT_ACK_CLUSTER_ID: ackEnvironment.FUNASR_ACK_CLUSTER_ID,
    PROCESSING_NODE_DOCUMENT_ACK_POOL_ID: 'npdocling123456789',
    PROCESSING_NODE_DOCUMENT_ACK_ENDPOINTS: 'http://docling-cpu.test.svc:8000,http://docling-cpu-elastic.test.svc:8000',
  };

  it('rejects a pool shared by document parsing and transcription, including ACS fallback', () => {
    const samePool = { ...separatePools, PROCESSING_NODE_DOCUMENT_ACK_POOL_ID: ackEnvironment.FUNASR_ACK_NODE_POOL_ID };
    expect(() => loadConfig('worker', samePool)).toThrow('INVALID_CONFIG:PROCESSING_NODE_DOCUMENT_ACK_POOL_ID');
    expect(() => loadConfig('worker', { ...samePool, ...acsEnvironment, FUNASR_COMPUTE_FALLBACK: 'ack-cpu',
      FUNASR_ACK_CALLBACK_ORIGIN: ackEnvironment.FUNASR_COMPUTE_CALLBACK_ORIGIN }))
      .toThrow('INVALID_CONFIG:PROCESSING_NODE_DOCUMENT_ACK_POOL_ID');
  });

  it('has independent idle and readiness budgets for the distinct pools', () => {
    expect(loadConfig('worker', { ...separatePools, PROCESSING_NODE_DOCUMENT_ACK_IDLE_SECONDS: '120', FUNASR_IDLE_MS: '12000' }))
      .toMatchObject({
        funAsr: { idleMs: 12000, compute: { baseUrl: ackEnvironment.FUNASR_ACK_BASE_URL, startupTimeoutMs: 600_000 } },
        processingNodes: { documentAck: { idleSeconds: 120, startupSeconds: 900 } },
      });
  });

  it('enables ACK CPU only with the explicit switch in the test environment', () => {
    const callback = { FUNASR_CALLBACK_SECRET: 'x'.repeat(32), FUNASR_COMPUTE_PROVIDER: 'ack-cpu', FUNASR_ACK_SCALING_ENABLED: 'true' };
    expect(loadFunAsrWorkflowConfig('api-server', { ...callback, APP_ENV: 'test' }, 'disabled')).toMatchObject({ role: 'api-server' });
    expect(() => loadFunAsrWorkflowConfig('api-server', { ...callback, APP_ENV: 'production' }, 'disabled')).toThrow('INVALID_CONFIG:APP_ENV');
    expect(() => loadFunAsrComputeConfig({ ...ackEnvironment, APP_ENV: 'development' })).toThrow('INVALID_CONFIG:APP_ENV');
    expect(() => loadFunAsrComputeConfig({ ...ackEnvironment, FUNASR_ACK_SCALING_ENABLED: 'false' })).toThrow('INVALID_CONFIG:FUNASR_ACK_SCALING_ENABLED');
  });

  it('validates the worker target, credentials, and configurable cold startup and capacity', () => {
    const dynamic = loadFunAsrWorkflowConfig('worker', ackEnvironment, 'disabled');
    expect(dynamic).toMatchObject({
      idleMs: 300_000,
      compute: { provider: 'ack-cpu', startupTimeoutMs: 600_000, baseUrl: ackEnvironment.FUNASR_ACK_BASE_URL },
    });
    expect(dynamic).not.toHaveProperty('compute.submissionConcurrency');
    expect(loadFunAsrComputeConfig({ ...ackEnvironment, FUNASR_ACK_SUBMISSION_CONCURRENCY: '' })).not.toHaveProperty('submissionConcurrency');
    expect(loadFunAsrWorkflowConfig('worker', { ...ackEnvironment, FUNASR_IDLE_MS: '12000',
      FUNASR_COMPUTE_STARTUP_TIMEOUT_SECONDS: '90', FUNASR_ACK_SUBMISSION_CONCURRENCY: '3' }, 'disabled')).toMatchObject({
      idleMs: 12_000, compute: { startupTimeoutMs: 90_000, submissionConcurrency: 3 },
    });
    expect(() => loadFunAsrComputeConfig({ ...ackEnvironment, FUNASR_ACK_NODE_POOL_ID: '../other-pool' })).toThrow('INVALID_CONFIG:FUNASR_ACK_NODE_POOL_ID');
    expect(() => loadFunAsrComputeConfig({ ...ackEnvironment, FUNASR_ACK_SUBMISSION_CONCURRENCY: '0' })).toThrow('INVALID_CONFIG:FUNASR_ACK_SUBMISSION_CONCURRENCY');
    expect(() => loadFunAsrWorkflowConfig('worker', { ...ackEnvironment, ALIYUN_RAM_ACCESS_KEY_SECRET: '' }, 'disabled')).toThrow('INVALID_CONFIG:ALIYUN_RAM_ACCESS_KEY_SECRET');
  });
  it('defaults to disabled without requiring Kubernetes credentials', () => {
    expect(loadFunAsrComputeConfig({})).toEqual({ provider: 'disabled' });
    expect(createFunAsrCompute(loadFunAsrComputeConfig({}))).toBeNull();
  });

  it('configures the VPC ACK endpoint and rejects arbitrary hosts', () => {
    expect(loadFunAsrComputeConfig({ ...ackEnvironment, FUNASR_ACK_ENDPOINT_MODE: 'vpc' }))
      .toMatchObject({ provider: 'ack-cpu', endpointMode: 'vpc' });
    expect(loadFunAsrComputeConfig(ackEnvironment)).not.toHaveProperty('endpointMode');
    expect(() => loadFunAsrComputeConfig({ ...ackEnvironment, FUNASR_ACK_ENDPOINT_MODE: 'https://other.example' }))
      .toThrow('INVALID_CONFIG:FUNASR_ACK_ENDPOINT_MODE');
  });

  it('configures the fixed endpoint without Kubernetes credentials', () => {
    expect(loadFunAsrComputeConfig({
      FUNASR_COMPUTE_PROVIDER: 'fixed',
      FUNASR_COMPUTE_FIXED_BASE_URL: 'http://funasr.internal:8000/',
    })).toEqual({ provider: 'fixed', baseUrl: 'http://funasr.internal:8000' });
  });

  it('accepts a single Server callback origin for ACS', () => {
    const config = loadFunAsrComputeConfig({
      ...acsEnvironment,
      FUNASR_COMPUTE_CALLBACK_ORIGIN: 'https://server.internal:8443/',
    });
    expect(config).toMatchObject({ options: {
      callbackOrigin: 'https://server.internal:8443',
      image: acsEnvironment.FUNASR_COMPUTE_IMAGE,
    } });
    expect(loadFunAsrComputeConfig(acsEnvironment)).not.toHaveProperty('options.callbackOrigin');
  });

  it('uses a pinned image and tries the same seven hardware candidates in each QoS batch', () => {
    const config = loadFunAsrComputeConfig(acsEnvironment);
    const hardware = [
      ['A10', 'cn-beijing-i'], ['G28Ti', 'cn-beijing-h'], ['G49E', 'cn-beijing-l'],
      ['G28Ti', 'cn-beijing-i'], ['G59', 'cn-beijing-l'], ['L20', 'cn-beijing-l'], ['L20N', 'cn-beijing-i'],
    ];
    expect(config).toMatchObject({
      provider: 'acs',
      connection: { apiUrl: 'https://kube.example.test:6443', caFile: '/run/kube/ca.crt', tokenFile: '/run/kube/token' },
      options: {
        namespace: 'funasr',
        batchSize: 7,
        image: acsEnvironment.FUNASR_COMPUTE_IMAGE,
        podCidrs: ['172.16.0.0/16', '10.2.0.0/24'],
        candidates: ['best-effort', 'default'].flatMap(qos => hardware.map(([model, zone]) => ({
          model, zone, driver: '580.95.05-open', qos,
        }))),
        legacyBatch: { batchSize: 3 },
      },
    });
  });

  it('accepts both QoS classes for the same GPU and rejects equivalent or invalid tiers', () => {
    const ordinary = { model: 'A10', zone: 'cn-beijing-i', driver: '580.95.05-open' };
    const bestEffort = { ...ordinary, qos: 'best-effort', driver: '581.0.0-open' };
    const configure = (candidates: unknown[]) => loadFunAsrComputeConfig({
      ...acsEnvironment, FUNASR_COMPUTE_CANDIDATES_JSON: JSON.stringify(candidates),
    });
    const custom = configure([ordinary, bestEffort]);
    expect(custom).toMatchObject({ options: { batchSize: 1, candidates: [bestEffort, { ...ordinary, qos: 'default' }],
      legacyBatch: { candidates: [ordinary, bestEffort], batchSize: 3 } } });
    expect(() => configure([ordinary, { ...ordinary, qos: 'default' }])).toThrow('INVALID_CONFIG:FUNASR_COMPUTE_CANDIDATES_JSON');
    expect(() => configure([{ ...ordinary, qos: 'spot' }])).toThrow('INVALID_CONFIG:FUNASR_COMPUTE_CANDIDATES_JSON');
  });

  it('requires a pinned CPU image and an explicit ACS pool limit for mixed capacity', () => {
    const cpuImage = 'registry.example/nano-cpu@sha256:' + '2'.repeat(64);
    const mixed = { ...acsEnvironment, FUNASR_API_TOKEN: 'fixture-token',
      FUNASR_COMPUTE_CALLBACK_ORIGIN: 'https://api.example.test', FUNASR_COMPUTE_CPU_IMAGE: cpuImage };
    const read = (overrides: Record<string, string>) => loadFunAsrWorkflowConfig('worker', { ...mixed, ...overrides }, 'disabled');
    expect(read({ FUNASR_COMPUTE_MAX_PODS: '5' })).toMatchObject({ maxComputePods: 5, compute: { options: { cpuImage } } });
    expect(() => read({})).toThrow('INVALID_CONFIG:FUNASR_COMPUTE_MAX_PODS');
    expect(() => read({ FUNASR_COMPUTE_MAX_PODS: '6' })).toThrow('INVALID_CONFIG:FUNASR_COMPUTE_MAX_PODS');
    expect(() => read({ FUNASR_COMPUTE_CPU_IMAGE: 'registry.example/nano-cpu:latest' })).toThrow('INVALID_CONFIG:FUNASR_COMPUTE_CPU_IMAGE');
  });

  it('accepts certificate paths and validates configured candidate identities', () => {
    expect(loadFunAsrComputeConfig({
      ...acsEnvironment,
      FUNASR_COMPUTE_KUBE_TOKEN_FILE: undefined,
      FUNASR_COMPUTE_KUBE_CLIENT_CERTIFICATE_FILE: '/run/kube/client.crt',
      FUNASR_COMPUTE_KUBE_CLIENT_KEY_FILE: '/run/kube/client.key',
      FUNASR_COMPUTE_BATCH_SIZE: '1',
      FUNASR_COMPUTE_CANDIDATES_JSON: JSON.stringify([{ model: 'A10', zone: 'cn-beijing-i', driver: '580.95.05-open' }]),
    })).toMatchObject({
      connection: { clientCertificateFile: '/run/kube/client.crt', clientKeyFile: '/run/kube/client.key' },
      options: { batchSize: 1, legacyBatch: { batchSize: 1 }, candidates: [
        { model: 'A10', zone: 'cn-beijing-i', driver: '580.95.05-open', qos: 'best-effort' },
        { model: 'A10', zone: 'cn-beijing-i', driver: '580.95.05-open', qos: 'default' },
      ] },
    });
  });

  it('allows more than one host size for the same GPU and zone', () => {
    const candidates = [
      { model: 'A10', zone: 'cn-beijing-i', driver: '580.95.05-open' },
      { model: 'A10', zone: 'cn-beijing-i', driver: '580.95.05-open', resources: { cpu: 8, memoryGiB: 32 } },
    ];
    const config = loadFunAsrComputeConfig({
      ...acsEnvironment,
      FUNASR_COMPUTE_CANDIDATES_JSON: JSON.stringify(candidates),
    });

    expect(config).toMatchObject({ provider: 'acs', options: { batchSize: 2,
      candidates: ['best-effort', 'default'].flatMap(qos => candidates.map(candidate => ({ ...candidate, qos }))) } });
  });

  it('preserves a measured inference profile across both quality tiers', () => {
    const candidate = { model: 'L20', zone: 'cn-beijing-l', driver: '580.95.05-open',
      resources: { cpu: 8, memoryGiB: 32 }, inference: { workers: 2, cpuThreads: 4, nanoBatchSize: 16 } };
    expect(loadFunAsrComputeConfig({
      ...acsEnvironment,
      FUNASR_COMPUTE_CANDIDATES_JSON: JSON.stringify([candidate]),
    })).toMatchObject({ options: { candidates: ['best-effort', 'default'].map(qos => ({ ...candidate, qos })) } });
  });

  it.each([
    { workers: 0, cpuThreads: 2 },
    { workers: 3, cpuThreads: 1 },
    { workers: 2, cpuThreads: 3 },
    { workers: 1.5, cpuThreads: 2 },
    { workers: 1, cpuThreads: 1, nanoBatchSize: 33 },
    { workers: 1, cpuThreads: 1, unknown: true },
  ])('rejects out-of-budget inference settings %j', inference => {
    expect(() => loadFunAsrComputeConfig({
      ...acsEnvironment,
      FUNASR_COMPUTE_CANDIDATES_JSON: JSON.stringify([
        { model: 'A10', zone: 'cn-beijing-i', driver: '580.95.05-open', inference },
      ]),
    })).toThrow('INVALID_CONFIG:FUNASR_COMPUTE_CANDIDATES_JSON');
  });

  it('treats omitted and explicit default host sizes as the same placement', () => {
    const candidate = { model: 'A10', zone: 'cn-beijing-i', driver: '580.95.05-open' };
    expect(() => loadFunAsrComputeConfig({
      ...acsEnvironment,
      FUNASR_COMPUTE_CANDIDATES_JSON: JSON.stringify([
        candidate, { ...candidate, resources: { cpu: 4, memoryGiB: 15 } },
      ]),
    })).toThrow('INVALID_CONFIG:FUNASR_COMPUTE_CANDIDATES_JSON');
  });

  it.each([
    { cpu: 8 },
    { cpu: 0, memoryGiB: 32 },
    { cpu: 8, memoryGiB: 15.5 },
    { cpu: 8, memoryGiB: 32, gpu: 2 },
  ])('rejects incomplete or invalid candidate host resources %j', resources => {
    expect(() => loadFunAsrComputeConfig({
      ...acsEnvironment,
      FUNASR_COMPUTE_CANDIDATES_JSON: JSON.stringify([
        { model: 'A10', zone: 'cn-beijing-i', driver: '580.95.05-open', resources },
      ]),
    })).toThrow('INVALID_CONFIG:FUNASR_COMPUTE_CANDIDATES_JSON');
  });

  it.each([
    ['FUNASR_COMPUTE_POD_CIDRS', '0.0.0.0/0'],
    ['FUNASR_COMPUTE_POD_CIDRS', '169.254.169.254/32'],
    ['FUNASR_COMPUTE_KUBE_API_URL', 'http://kube.example.test:6443'],
    ['FUNASR_COMPUTE_KUBE_API_URL', 'https://user:secret@kube.example.test/'],
    ['FUNASR_COMPUTE_CALLBACK_ORIGIN', 'https://server.internal/callback'],
    ['FUNASR_COMPUTE_CALLBACK_ORIGIN', 'http://server.internal:0'],
    ['FUNASR_COMPUTE_CALLBACK_ORIGIN', 'https://user:secret@server.internal'],
    ['FUNASR_COMPUTE_CALLBACK_ORIGIN', 'http://server.internal,other.internal'],
    ['FUNASR_COMPUTE_CALLBACK_ORIGIN', 'http://$(API_TOKEN).internal'],
    ['FUNASR_COMPUTE_IMAGE', 'registry.example.test/team/funasr:latest'],
    ['FUNASR_COMPUTE_CANDIDATES_JSON', '[]'],
    ['FUNASR_COMPUTE_CANDIDATES_JSON', '[{"model":"a/b","zone":"cn-beijing-i","driver":"580.95.05-open"}]'],
    ['FUNASR_COMPUTE_BATCH_SIZE', '0'],
    ['FUNASR_COMPUTE_BATCH_SIZE', '9'],
    ['FUNASR_COMPUTE_GPU_WORKERS', '0'],
    ['FUNASR_COMPUTE_LIFETIME_SECONDS', '600'],
  ])('rejects invalid %s without reporting the supplied value', (key, value) => {
    expect(() => loadFunAsrComputeConfig({ ...acsEnvironment, [key]: value })).toThrow(
      new Error('INVALID_CONFIG:' + key),
    );
  });
});

describe('FunASR compute readiness', () => {
  it('only probes readiness and never follows redirects', async () => {
    const fetch = vi.fn(async () => Response.json({ status: 'ready', device: 'cuda:0' }));
    vi.stubGlobal('fetch', fetch);
    const compute = new FixedFunAsrCompute('http://funasr.internal:8000');
    await compute.start('recording-test');
    await expect(compute.status('recording-test')).resolves.toEqual({
      state: 'ready', baseUrl: 'http://funasr.internal:8000',
    });
    await expect(compute.release('recording-test')).resolves.toBe('released');
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith(new URL('http://funasr.internal:8000/readyz'), expect.objectContaining({
      method: 'GET', redirect: 'error',
    }));
  });

  it.each([
    () => Response.json({ status: 'ready', device: 'cpu' }),
    () => Response.json({ status: 'ready', device: 'cuda:0' }, { status: 503 }),
    () => new Response('x'.repeat(70 * 1024)),
  ])('rejects incompatible or oversized readiness responses', async response => {
    vi.stubGlobal('fetch', vi.fn(async () => response()));
    await expect(checkFunAsrReady('http://funasr.internal:8000')).resolves.toBe(false);
  });

  it.each([[200, 'cpu', true], [202, 'cpu', false], [503, 'cpu', false], [200, 'cuda:0', false]] as const)(
    'requires HTTP 200 and CPU device for the ACK pool (%s, %s)', async (status, device, expected) => {
      vi.stubGlobal('fetch', vi.fn(async () => Response.json({ status: 'ready', device, max_concurrency: 2 }, { status })));
      await expect(checkFunAsrReady('http://funasr.internal:8000', undefined, 'cpu')).resolves.toBe(expected);
    },
  );
  it.each([1, 2, 4, 8])('returns the ready CPU Pod capacity of %s', async maxConcurrency => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ status: 'ready', device: 'cpu', max_concurrency: maxConcurrency })));
    await expect(readFunAsrCpuCapacity('http://funasr.internal:8000')).resolves.toBe(maxConcurrency);
  });

  it.each([undefined, 0, -1, 1.25, '4', 2_147_483_648])('rejects invalid CPU capacity %s', async maxConcurrency => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ status: 'ready', device: 'cpu', max_concurrency: maxConcurrency })));
    await expect(readFunAsrCpuCapacity('http://funasr.internal:8000')).resolves.toBeNull();
    await expect(checkFunAsrReady('http://funasr.internal:8000', undefined, 'cpu')).resolves.toBe(false);
  });

  it('requires ready status before exposing CPU capacity', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ status: 'starting', device: 'cpu', max_concurrency: 2 })));
    await expect(readFunAsrCpuCapacity('http://funasr.internal:8000')).resolves.toBeNull();
  });

  it('propagates a caller abort', async () => {
    const signal = AbortSignal.abort(new Error('cancelled'));
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    await expect(checkFunAsrReady('http://funasr.internal:8000', signal)).rejects.toThrow('cancelled');
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('Nano image and admission contract', () => {
  it('requires a pinned GPU image and configures bounded GPU scheduling', () => {
    for (const value of ['', 'registry.example/nano:latest']) {
      expect(() => loadFunAsrComputeConfig({ ...acsEnvironment, FUNASR_COMPUTE_IMAGE: value })).toThrow('INVALID_CONFIG:FUNASR_COMPUTE_IMAGE');
    }
    const worker = { ...acsEnvironment, FUNASR_API_TOKEN: 'fixture', FUNASR_COMPUTE_CALLBACK_ORIGIN: 'https://server.test',
      FUNASR_COMPUTE_STARTUP_TIMEOUT_SECONDS: '180', FUNASR_COMPUTE_GPU_SCHEDULE_TIMEOUT_SECONDS: '30' };
    expect(loadFunAsrWorkflowConfig('worker', worker, 'disabled')).toMatchObject({
      compute: { options: { gpuScheduleTimeoutSeconds: 30 } }, computeWaitMs: 3 * 240_000,
    });
    expect(() => loadFunAsrComputeConfig({ ...worker, FUNASR_COMPUTE_GPU_SCHEDULE_TIMEOUT_SECONDS: '181' }))
      .toThrow('INVALID_CONFIG:FUNASR_COMPUTE_GPU_SCHEDULE_TIMEOUT_SECONDS');
  });

  it('selects the existing ACK pool with a separate CPU callback when fallback is enabled', () => {
    const worker = { ...ackEnvironment, ...acsEnvironment, FUNASR_COMPUTE_FALLBACK: 'ack-cpu',
      FUNASR_ACK_CALLBACK_ORIGIN: 'http://server.ns-applications.svc:3000' };
    expect(loadFunAsrWorkflowConfig('worker', worker, 'disabled')).toMatchObject({
      idleMs: 10_000, ackFallbackIdleMs: 300_000,
      compute: { provider: 'acs', ackFallback: {
        provider: 'ack-cpu', baseUrl: ackEnvironment.FUNASR_ACK_BASE_URL,
        nodePoolId: ackEnvironment.FUNASR_ACK_NODE_POOL_ID, callbackOrigin: worker.FUNASR_ACK_CALLBACK_ORIGIN,
      } },
    });
    expect(() => loadFunAsrComputeConfig({ ...worker, FUNASR_ACK_CALLBACK_ORIGIN: '' }))
      .toThrow('INVALID_CONFIG:FUNASR_ACK_CALLBACK_ORIGIN');
    expect(() => loadFunAsrComputeConfig({ ...worker, FUNASR_COMPUTE_FALLBACK: 'acs' }))
      .toThrow('INVALID_CONFIG:FUNASR_COMPUTE_FALLBACK');
    expect(() => loadFunAsrComputeConfig({ ...worker, APP_ENV: 'production' })).toThrow('INVALID_CONFIG:APP_ENV');
  });

  it.each(['cpu', 'cuda:0'] as const)('accepts only the Nano model and correct device on ACS %s', async device => {
    const body = { status: 'ready', device, max_concurrency: 1, asr_model: 'Fun-ASR-Nano-2512' };
    for (const [response, valid] of [[body, true], [{ ...body, device: 'other' }, false],
      [{ ...body, asr_model: undefined }, false], [{ ...body, max_concurrency: 0 }, false]] as const) {
      vi.stubGlobal('fetch', vi.fn(async () => Response.json(response)));
      await expect(checkNanoReady('http://funasr.internal:8000', undefined, device)).resolves.toBe(valid);
    }
  });
});
