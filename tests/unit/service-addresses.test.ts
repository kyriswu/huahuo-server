import { describe, expect, it } from 'vitest';
import { loadApiServiceBaseUrl } from '../../src/config/service-addresses.js';
import { loadConfig } from '../../src/config/config.js';
import { env } from '../helpers.js';

describe('API service address for an independently deployed Admin', () => {
  it('adds only an explicitly configured private IPv4 origin in development', () => {
    const local = { ...env, APP_ENV: 'development', ADMIN_PUBLIC_BASE_URL: 'http://127.0.0.1:3001' };
    expect(loadConfig('admin', local).adminLanOrigin).toBeUndefined();
    expect(loadConfig('admin', { ...local, ADMIN_LAN_HOST: '192.168.1.5' })).toMatchObject({
      adminOrigin: 'http://127.0.0.1:3001', adminLanOrigin: 'http://192.168.1.5:3001',
    });
    for (const host of ['0.0.0.0', '8.8.8.8', '192.168.1.500', 'example.org']) {
      expect(() => loadConfig('admin', { ...local, ADMIN_LAN_HOST: host })).toThrow('INVALID_CONFIG:ADMIN_LAN_HOST');
    }
    expect(() => loadConfig('admin', { ...env, ADMIN_LAN_HOST: '192.168.1.5' })).toThrow('INVALID_CONFIG:ADMIN_LAN_HOST');
  });
  it('keeps the service, public API and Admin origins independent across roles', () => {
    for (const role of ['api-server', 'admin', 'worker', 'scheduler'] as const) {
      const config = loadConfig(role, { ...env, API_SERVICE_BASE_URL: 'http://10.20.0.5:3000/',
        APP_PUBLIC_BASE_URL: 'https://api.example.test', ADMIN_PUBLIC_BASE_URL: 'https://admin.example.test' });
      expect(config.apiServiceBaseUrl).toBe('http://10.20.0.5:3000');
      expect(config.appPublicBaseUrl).toBe('https://api.example.test');
      expect(config.adminOrigin).toBe('https://admin.example.test');
    }
  });
  it('uses explicitly configured public API as the default and never invents a container/localhost address', () => {
    expect(loadApiServiceBaseUrl({ APP_PUBLIC_BASE_URL: 'https://api.example.test/' })).toBe('https://api.example.test');
    expect(loadApiServiceBaseUrl({})).toBeUndefined();
    expect(loadApiServiceBaseUrl({ API_SERVICE_BASE_URL: '' })).toBeUndefined();
    expect(loadApiServiceBaseUrl({ ADMIN_PUBLIC_BASE_URL: 'https://admin.example.test' })).toBeUndefined();
  });
  it('accepts service DNS and proxy path prefixes without selecting a container', () => {
    expect(loadApiServiceBaseUrl({ API_SERVICE_BASE_URL: 'https://api.internal.example/services/huahuo/' }))
      .toBe('https://api.internal.example/services/huahuo');
  });
  it.each(['ftp://10.20.0.5', 'http://user:secret@10.20.0.5', 'https://api.example.test/?token=secret', 'https://api.example.test/#secret', 'api.example.test:3000'])(
    'rejects malformed or secret-bearing service address without exposing it (%#)', url => {
      expect(() => loadApiServiceBaseUrl({ API_SERVICE_BASE_URL: url })).toThrow('INVALID_CONFIG:API_SERVICE_BASE_URL');
    });
});
