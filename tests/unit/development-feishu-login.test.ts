import { afterEach, expect, test, vi } from 'vitest';
import { feishuLoginConfig, startFeishuLogin } from '../../src/integrations/feishu-login.js';

afterEach(() => vi.unstubAllGlobals());

test('development sends the configured callback domain with its flow', async () => {
  const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(new Response(JSON.stringify({ flow: 'x'.repeat(43) }))));
  vi.stubGlobal('fetch', fetchMock);
  const settings = feishuLoginConfig({
    HUAHUO_AUTH_URL: 'https://auth.example.test',
    HUAHUO_AUTH_PUBLIC_ORIGIN: 'https://auth.example.test',
    HUAHUO_AUTH_ENVIRONMENT: 'development',
    HUAHUO_AUTH_CLIENT_SECRET: 'development-fixture-secret-with-32-bytes',
  }, 'http://dev.example.test:4500')!;
  await startFeishuLogin(settings, 'huahuo-admin', '/admin/api/v1/feishu/callback');
  expect(JSON.parse(fetchMock.mock.calls[0]![1].body)).toEqual({
    challenge: expect.any(String), callback: 'http://dev.example.test:4500/admin/api/v1/feishu/callback',
  });
  settings.environment = 'test';
  await startFeishuLogin(settings, 'huahuo-admin', '/admin/api/v1/feishu/callback');
  expect(JSON.parse(fetchMock.mock.calls[1]![1].body)).toEqual({ challenge: expect.any(String) });
});

test('production still requires an HTTPS application origin', () => {
  expect(() => feishuLoginConfig({
    HUAHUO_AUTH_URL: 'https://auth.example.test',
    HUAHUO_AUTH_PUBLIC_ORIGIN: 'https://auth.example.test',
    HUAHUO_AUTH_ENVIRONMENT: 'production',
    HUAHUO_AUTH_CLIENT_SECRET: 'production-fixture-secret-with-32-bytes',
  }, 'http://dev.example.test:4500')).toThrow('Invalid Feishu login origin');
});
