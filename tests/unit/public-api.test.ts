import { afterEach, expect, it, vi } from 'vitest';
import { registerPublicApi } from '../../src/http/public-api.js';
import { buildApiServer } from '../../src/apps/api-server.js';
import { AppConfigs } from '../../src/modules/app-configs/service.js';
import { RuntimeSettings } from '../../src/modules/runtime-settings/service.js';
import { config, dependencies } from '../helpers.js';

afterEach(() => vi.restoreAllMocks());

it('serves App configuration anonymously under the public prefix without loading user settings', async () => {
  const publicView = vi.spyOn(AppConfigs.prototype, 'publicView').mockResolvedValue({ data: { helpEmail: 'help@example.com', enabled: false }, cacheable: true });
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

it('accepts comma-separated or repeated public keys and rejects invalid filters before reading', async () => {
  const publicView = vi.spyOn(AppConfigs.prototype, 'publicView').mockResolvedValue({ data: { filter_icon_url: [], help: false }, cacheable: true });
  const enter = vi.spyOn(RuntimeSettings.prototype, 'enter').mockImplementation(async done => done());
  const app = await buildApiServer({ config: config(), dependencies: dependencies() });
  const path = '/api/v1/public/app-config';
  try {
    for (const query of ['keys=filter_icon_url,help', 'keys=filter_icon_url&keys=help', 'keys=filter_icon_url%2Chelp&keys=help']) {
      const reply = await app.inject(path + '?' + query);
      expect(reply.statusCode, reply.body).toBe(200);
      expect(reply.json().data).toEqual({ filter_icon_url: [], help: false });
      expect(reply.headers['cache-control']).toBe('private, max-age=60');
      expect(publicView).toHaveBeenLastCalledWith(['filter_icon_url', 'help']);
    }
    const keys = Array.from({ length: 50 }, (_, index) => 'k' + index);
    expect((await app.inject(path + '?keys=' + keys.join(','))).statusCode).toBe(200);
    expect(publicView).toHaveBeenLastCalledWith(keys);
    for (const query of [
      'keys=', 'keys=help,', 'keys=,help', 'keys=a,,b', 'keys=a&keys=', 'keys=help,0bad', 'keys=bad.key',
      'keys=constructor', 'keys=help,prototype', 'keys=help,' + 'a'.repeat(65), 'key=help',
      'keys=' + keys.join(',') + ',extra', 'keys=' + keys.join('&keys=') + '&keys=extra',
    ]) {
      const reply = await app.inject(path + '?' + query);
      expect(reply.statusCode, query).toBe(400);
      expect(reply.headers['cache-control']).not.toBe('private, max-age=60');
    }
    expect(publicView).toHaveBeenCalledTimes(4);
    expect(enter).not.toHaveBeenCalled();
    expect(app.swagger().paths?.[path]?.get?.parameters).toContainEqual(expect.objectContaining({ name: 'keys', in: 'query' }));
  } finally { await app.close(); }
});

it('reads one public key without a session, a full config read or a user settings lookup', async () => {
  const publicView = vi.spyOn(AppConfigs.prototype, 'publicView');
  const read = vi.spyOn(AppConfigs.prototype, 'publicByKey').mockResolvedValue({ data: { helpEmail: 'help@example.com' }, cacheable: true });
  const enter = vi.spyOn(RuntimeSettings.prototype, 'enter').mockImplementation(async done => done());
  const app = await buildApiServer({ config: config(), dependencies: dependencies() });
  const path = '/api/v1/public/app-config/';
  try {
    for (const headers of [{}, { authorization: 'Bearer invalid' }]) {
      const reply = await app.inject({ url: path + 'helpEmail', headers });
      expect(reply.statusCode, reply.body).toBe(200);
      expect(reply.json().data).toEqual({ helpEmail: 'help@example.com' });
      expect(reply.headers['cache-control']).toBe('private, max-age=60');
    }
    for (const key of ['0bad', 'key.with.dot', 'constructor', 'prototype', 'a'.repeat(65)]) {
      expect((await app.inject(path + key)).statusCode, key).toBe(400);
    }
    expect(read.mock.calls).toEqual([['helpEmail'], ['helpEmail']]);
    expect(publicView).not.toHaveBeenCalled();
    expect(enter).not.toHaveBeenCalled();
    expect(app.swagger().paths?.[path + '{key}']?.get?.security).toEqual([]);
  } finally { await app.close(); }
});

it('does not rewrite public URLs to protected, internal or admin handlers or keep the old configuration path', async () => {
  vi.spyOn(RuntimeSettings.prototype, 'enter').mockImplementation(async done => done());
  const publicView = vi.spyOn(AppConfigs.prototype, 'publicView').mockResolvedValue({ data: {}, cacheable: true });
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
