import { afterEach, expect, it, vi } from 'vitest';
import { sts } from 'tencentcloud-sdk-nodejs-sts';
import { loadSpeechConfig } from '../../src/config/speech.js';
import { loadConfig } from '../../src/config/config.js';
import { TencentSpeechSts } from '../../src/integrations/tencent-sts.js';
import { buildBase } from '../../src/apps/base.js';
import { registerSpeechRoutes, speechCredentialsPath } from '../../src/modules/speech/routes.js';
import { SpeechService } from '../../src/modules/speech/service.js';
import { config, dependencies, env } from '../helpers.js';
import { DomainError } from '../../src/lib/domain-error.js';

const speech = { appId: '1250000001', secretId: 'fixture-permanent-id', secretKey: 'fixture-permanent-secret' };
const enabled = { TENCENT_ASR_ENABLED: 'true', TENCENT_ASR_APP_ID: speech.appId,
  TENCENT_ASR_SECRET_ID: speech.secretId, TENCENT_ASR_SECRET_KEY: speech.secretKey };
const credentials = () => ({ appId: speech.appId, tmpSecretId: 'fixture-temporary-id', tmpSecretKey: 'fixture-temporary-secret',
  token: 'fixture-sts-token', expiresAt: Math.floor(Date.now() / 1000) + 1800 });
const headers = { 'x-huahuo-user-id': '11111111-1111-4111-8111-111111111111',
  'x-huahuo-session-id': '22222222-2222-4222-8222-222222222222', 'x-huahuo-auth-method': 'bearer' };

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

it('defaults off and loads permanent keys only for the API role', () => {
  expect(loadSpeechConfig('api-server', {})).toBeUndefined();
  expect(loadConfig('api-server', { ...env, ...enabled }).speech).toEqual(speech);
  for (const role of ['admin', 'worker', 'scheduler', 'migrate'] as const) {
    expect(loadConfig(role, { ...env, ...enabled }).speech).toBeUndefined();
  }
});

it('rejects incomplete or invalid enabled configuration without exposing values', () => {
  for (const key of ['TENCENT_ASR_APP_ID', 'TENCENT_ASR_SECRET_ID', 'TENCENT_ASR_SECRET_KEY']) {
    expect(() => loadSpeechConfig('api-server', { ...enabled, [key]: '' })).toThrow('INVALID_CONFIG:' + key);
  }
  expect(() => loadSpeechConfig('api-server', { ...enabled, TENCENT_ASR_APP_ID: 'not-an-id' })).toThrow('INVALID_CONFIG:TENCENT_ASR_APP_ID');
  expect(() => loadSpeechConfig('api-server', { TENCENT_ASR_ENABLED: 'yes' })).toThrow('INVALID_CONFIG:TENCENT_ASR_ENABLED');
});

it('uses the official STS SDK with only realtime ASR permission and URL-encoded policy', async () => {
  const c = credentials();
  const sdk = vi.spyOn(sts.v20180813.Client.prototype, 'GetFederationToken').mockResolvedValue({
    Credentials: { TmpSecretId: c.tmpSecretId, TmpSecretKey: c.tmpSecretKey, Token: c.token }, ExpiredTime: c.expiresAt,
    RequestId: '33333333-3333-4333-8333-333333333333',
  });
  const result = await new TencentSpeechSts(speech).issue();
  expect(result.credentials).toEqual(c);
  const request = sdk.mock.calls[0]![0];
  expect(request).toMatchObject({ Name: 'HuahuoRealtimeSpeech', DurationSeconds: 1800 });
  expect(JSON.parse(decodeURIComponent(request.Policy))).toEqual({ version: '2.0',
    statement: [{ effect: 'allow', action: ['name/asr:RealtimeRecognition'], resource: '*' }] });
});

it('discards credential-bearing SDK errors and invalid/near-expiry responses', async () => {
  const sdk = vi.spyOn(sts.v20180813.Client.prototype, 'GetFederationToken');
  const issuer = new TencentSpeechSts(speech);
  sdk.mockRejectedValue(new Error('sensitive payload: ' + speech.secretKey));
  const failure = await issuer.issue().catch((error: Error) => error);
  expect(failure).toMatchObject({ statusCode: 503, code: 'SPEECH_PROVIDER_UNAVAILABLE' });
  expect(failure).not.toHaveProperty('cause');
  expect(JSON.stringify(failure)).not.toContain(speech.secretKey);
  const c = credentials();
  for (const response of [{}, { Credentials: { TmpSecretId: c.tmpSecretId, TmpSecretKey: c.tmpSecretKey, Token: c.token },
    ExpiredTime: Math.floor(Date.now() / 1000) + 30 }]) {
    sdk.mockResolvedValue(response);
    await expect(issuer.issue()).rejects.toMatchObject({ code: 'SPEECH_PROVIDER_UNAVAILABLE' });
  }
});

it('publishes an authenticated, no-body contract and never logs the credential response', async () => {
  const lines: string[] = [];
  const app = await buildBase({ config: { ...config(), logLevel: 'info' }, dependencies: dependencies(),
    loggerStream: { write: (value: string) => { lines.push(value); } } });
  const get = vi.spyOn(SpeechService.prototype, 'credentials').mockResolvedValue({ ...credentials(), serverTime: Math.floor(Date.now() / 1000) });
  // The route test substitutes the service; database/session enforcement has separate real-dependency tests.
  registerSpeechRoutes(app, Object.create(SpeechService.prototype) as SpeechService);
  try {
    const inject = (options = {}) => app.inject({ method: 'POST', url: speechCredentialsPath, headers, ...options });
    expect((await inject({ headers: {} })).statusCode).toBe(401);
    expect(get).not.toHaveBeenCalled();
    expect((await inject({ payload: { policy: '*' } })).statusCode).toBe(400);
    expect((await inject({ payload: {} })).statusCode).toBe(400);
    expect((await inject({ url: speechCredentialsPath + '?userId=x' })).statusCode).toBe(400);
    expect((await inject({ headers: { ...headers, 'idempotency-key': 'key' } })).statusCode).toBe(400);
    const response = await inject();
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json().data.token).toBe('fixture-sts-token');
    const spec = app.swagger();
    expect(spec.paths?.[speechCredentialsPath]?.post?.security).toEqual([{ bearerAuth: [] }]);
    expect(spec).toMatchObject({ components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } } } });
    get.mockRejectedValue(new DomainError(429, 'SPEECH_RATE_LIMITED'));
    expect((await inject()).headers['retry-after']).toBe('60');
    get.mockRejectedValue(new DomainError(503, 'SPEECH_PROVIDER_UNAVAILABLE'));
    expect((await inject()).json().error.code).toBe('SPEECH_PROVIDER_UNAVAILABLE');
    const output = lines.join('');
    for (const secret of ['fixture-sts-token', 'fixture-temporary-id', 'fixture-temporary-secret', speech.secretKey]) {
      expect(output).not.toContain(secret);
    }
  } finally { await app.close(); }
});

it('passes the HTTPS proxy to the SDK and respects NO_PROXY', async () => {
  for (const key of ['https_proxy', 'http_proxy', 'all_proxy', 'ALL_PROXY', 'no_proxy', 'npm_config_proxy', 'npm_config_https_proxy', 'npm_config_no_proxy']) vi.stubEnv(key, '');
  vi.stubEnv('HTTPS_PROXY', 'http://proxy.example:3128');
  vi.stubEnv('NO_PROXY', 'localhost,.svc,.cluster.local');
  const c = credentials();
  const sdk = vi.spyOn(sts.v20180813.Client.prototype, 'GetFederationToken').mockResolvedValue({
    Credentials: { TmpSecretId: c.tmpSecretId, TmpSecretKey: c.tmpSecretKey, Token: c.token }, ExpiredTime: c.expiresAt,
  });
  await new TencentSpeechSts(speech).issue();
  expect(sdk.mock.contexts[0]).toHaveProperty('profile.httpProfile.proxy', 'http://proxy.example:3128');
  vi.stubEnv('http_proxy', 'http://fallback.example:3128');
  vi.stubEnv('NO_PROXY', 'sts.tencentcloudapi.com');
  await new TencentSpeechSts(speech).issue();
  expect(sdk.mock.contexts[1]).toHaveProperty('profile.httpProfile.proxy', undefined);
  expect(sdk.mock.contexts[1]).toHaveProperty('profile.httpProfile.agent', expect.any(Object));
});

it('validates the dedicated proxy and prioritizes it over ambient proxies', async () => {
  expect(loadSpeechConfig('api-server', { ...enabled, TENCENT_ASR_PROXY_URL: 'http://proxy.example:3128' })?.proxyUrl).toBe('http://proxy.example:3128');
  for (const proxy of ['file:///tmp/proxy', 'http://user:password@proxy.example', 'http://proxy.example/path']) {
    expect(() => loadSpeechConfig('api-server', { ...enabled, TENCENT_ASR_PROXY_URL: proxy })).toThrow('INVALID_CONFIG:TENCENT_ASR_PROXY_URL');
  }
  vi.stubEnv('HTTPS_PROXY', 'http://ambient.example:3128');
  const c = credentials();
  const sdk = vi.spyOn(sts.v20180813.Client.prototype, 'GetFederationToken').mockResolvedValue({
    Credentials: { TmpSecretId: c.tmpSecretId, TmpSecretKey: c.tmpSecretKey, Token: c.token }, ExpiredTime: c.expiresAt,
  });
  await new TencentSpeechSts({ ...speech, proxyUrl: 'http://dedicated.example:3128' }).issue();
  expect(sdk.mock.contexts[0]).toHaveProperty('profile.httpProfile.proxy', 'http://dedicated.example:3128');
});
