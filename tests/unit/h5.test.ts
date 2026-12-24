import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { buildH5Server } from '../../src/apps/h5.js';
import { loadH5Config } from '../../src/config/h5.js';

describe('isolated H5 container', () => {
  let root: string;
  let app: FastifyInstance;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'huahuo-h5-'));
    await mkdir(join(root, 'assets'));
    await writeFile(join(root, 'index.html'), '<!doctype html><title>H5 fixture</title>');
    await writeFile(join(root, 'knowledge-graph.html'), '<!doctype html><title>Graph fixture</title>');
    for (const page of ['membership', 'costs']) {
      await writeFile(join(root, page + '.html'), `<!doctype html><title>${page} demo</title>`);
    }
    await writeFile(join(root, 'assets/main-test.js'), 'export const ready = true;');
    app = await buildH5Server({ root, logger: false });
  });
  afterEach(async () => { await app?.close(); await rm(root, { recursive: true, force: true }); });
  it.each(['/membership', '/membership/', '/costs', '/costs/'])('serves an isolated demo at %s', async url => {
    const response = await app.inject({ url: url + '?demo=1', headers: { accept: 'text/html' } });
    expect(response.statusCode).toBe(200);
    expect(response.body).toContain(`<title>${url.split('/')[1]} demo</title>`);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers['x-robots-tag']).toContain('noindex');
    expect(response.headers['content-security-policy']).toContain("default-src 'self'");
  });
  it.each(['/', '/h5', '/h5/invite?code=example', '/invite/example', '/membership/other', '/costs-extra'])('serves browser route %s', async url => {
    const response = await app.inject({ url, headers: { accept: 'text/html' } });
    expect(response.statusCode).toBe(200);
    expect(response.body).toContain('H5 fixture');
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers['x-content-type-options']).toBe('nosniff');
  });
  it.each(['/assets/missing.js', '/missing.css', '/api/v1/me', '/admin', '/internal/status', '/health/missing', '/.env', '/foo/.git/config', '/%61pi/v1/me', '/%61dmin'])('does not serve HTML for %s', async url => {
    const response = await app.inject({ url, headers: { accept: 'text/html' } });
    expect(response.statusCode).toBe(404);
    expect(response.body).not.toContain('H5 fixture');
  });
  it.each(['/knowledge-graph', '/knowledge-graph/?entry=app'])('serves the standalone graph directly at %s', async url => {
    const response = await app.inject({ url, headers: { accept:'text/html' } });
    expect(response.statusCode).toBe(200);
    expect(response.body).toContain('Graph fixture');
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers['content-security-policy']).toContain("default-src 'self'");
  });
  it('rejects malformed URL encoding before routing', async () => {
    const response = await app.inject('/bad%ZZ');
    expect(response.statusCode).toBe(400);
    expect(response.body).not.toContain('H5 fixture');
  });
  it('serves static assets and HEAD without SPA fallback', async () => {
    const asset = await app.inject('/assets/main-test.js');
    expect(asset.statusCode).toBe(200);
    expect(asset.headers['cache-control']).toContain('immutable');
    expect((await app.inject({ method: 'HEAD', url: '/' })).body).toBe('');
    expect((await app.inject({ method: 'POST', url: '/' })).statusCode).toBe(404);
    expect((await app.inject({ url: '/invite', headers: { accept: 'application/json' } })).statusCode).toBe(404);
  });
  it.each(['live', 'ready'])('provides semantic %s health', async status => {
    expect((await app.inject(`/health/${status}`)).json()).toEqual({ success: true, data: { service: 'h5', status } });
  });
  it('fails startup when the built index is absent', async () => {
    await rm(join(root, 'index.html'));
    await expect(buildH5Server({ root, logger: false })).rejects.toThrow();
  });
});

describe('H5 configuration without backend secrets', () => {
  it('accepts the dedicated test origin', () => {
    expect(loadH5Config({ APP_ENV: 'test', H5_PUBLIC_BASE_URL: 'https://h5-test.hzkeyouxiang.cn' })).toMatchObject({ port: 3000, publicBaseUrl: 'https://h5-test.hzkeyouxiang.cn' });
    expect(loadH5Config({}).port).toBe(3000);
  });
  it.each([
    { PORT: '0' }, { PORT: '3e3' }, { PORT: '65536' }, { APP_ENV: 'unknown' },
    { APP_ENV: 'test' }, { H5_PUBLIC_BASE_URL: 'https://example.com/path' },
    { APP_ENV: 'test', H5_PUBLIC_BASE_URL: 'http://example.com' },
    { H5_PUBLIC_BASE_URL: 'https://user:password@example.com' },
  ])('rejects invalid configuration %j', env => {
    expect(() => loadH5Config(env)).toThrow('INVALID_H5_CONFIG');
  });
});
