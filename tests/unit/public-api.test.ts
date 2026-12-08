import { afterEach, expect, it, vi } from 'vitest';
import { registerPublicApi } from '../../src/http/public-api.js';
import { buildApiServer } from '../../src/apps/api-server.js';
import { AppConfigs } from '../../src/modules/app-configs/service.js';
import { RuntimeSettings } from '../../src/modules/runtime-settings/service.js';
import { config, dependencies } from '../helpers.js';

afterEach(() => vi.restoreAllMocks());

it('serves App configuration anonymously under the public prefix without loading user settings', async () => {
  const publicView = vi.spyOn(AppConfigs.prototype, 'publicView').mockResolvedValue({ helpEmail: 'help@example.com', enabled: false });
  const enter = vi.spyOn(RuntimeSettings.prototype, 'enter').mockImplementation(async done => done());
  const app = await buildApiServer({ config: config(), dependencies: dependencies() });
  try {
    for (const headers of [{}, { authorization: 'Bearer invalid' }]) {
      const reply = await app.inject({ url: '/api/v1/public/app-config', headers });
      expect(reply.statusCode, reply.body).toBe(200);
      expect(reply.json().data).toEqual({ helpEmail: 'help@example.com', enabled: false });
      expect(reply.headers['cache-control']).toBe('private, max-age=60');
    }
    expect(publicView).toHaveBeenCalledTimes(2);
    expect(enter).not.toHaveBeenCalled();
    expect(app.swagger().paths?.['/api/v1/public/app-config']?.get?.security).toEqual([]);
  } finally { await app.close(); }
});

it('does not rewrite public URLs to protected, internal or admin handlers or keep the old configuration path', async () => {
  vi.spyOn(RuntimeSettings.prototype, 'enter').mockImplementation(async done => done());
  const publicView = vi.spyOn(AppConfigs.prototype, 'publicView').mockResolvedValue({});
  const app = await buildApiServer({ config: config(), dependencies: dependencies() });
  try {
    for (const url of ['/api/v1/app-config', '/api/v1/public/me/status', '/api/v1/public/admin/api/v1/app-configs', '/api/v1/public/internal/v1/gateway/auth', '/api/v1/publicity/app-config']) {
      expect((await app.inject(url)).statusCode, url).toBe(404);
    }
    expect((await app.inject({ method: 'POST', url: '/api/v1/public/app-config' })).statusCode).toBe(404);
    expect((await app.inject('/api/v1/me/status')).statusCode).toBe(401);
    expect(publicView).not.toHaveBeenCalled();
    expect(app.swagger().paths?.['/api/v1/app-config']).toBeUndefined();
  } finally { await app.close(); }
});

it('gives future public modules the same prefix, anonymous OpenAPI contract and settings exemption', async () => {
  const enter = vi.spyOn(RuntimeSettings.prototype, 'enter').mockImplementation(async done => done());
  const app = await buildApiServer({ config: config(), dependencies: dependencies() });
  registerPublicApi(app, publicApi => { publicApi.get('/future-feature', async () => ({ available: true })); });
  try {
    const reply = await app.inject('/api/v1/public/future-feature');
    expect(reply.statusCode).toBe(200);
    expect(reply.json()).toEqual({ available: true });
    expect(enter).not.toHaveBeenCalled();
    expect(app.swagger().paths?.['/api/v1/public/future-feature']?.get?.security).toEqual([]);
  } finally { await app.close(); }
});
