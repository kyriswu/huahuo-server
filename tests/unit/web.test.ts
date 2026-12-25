import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { FastifyInstance } from 'fastify';
import { buildWebServer } from '../../src/apps/web.js';

describe('huahuo-web', () => {
  let root: string;
  let app: FastifyInstance;
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'huahuo-web-'));
    await mkdir(join(root, 'assets'));
    await writeFile(join(root, 'index.html'), '<title>Web fixture</title>');
    await writeFile(join(root, 'assets/app-test.js'), 'export const ready = true;');
    app = await buildWebServer({ root, logger: false });
  });
  afterAll(async () => {
    await app?.close();
    await rm(root, { recursive: true, force: true });
  });
  it.each(['/', '/services'])('serves the shared page %s on direct navigation', async url => {
    const response = await app.inject(url);
    expect(response.statusCode).toBe(200);
    expect(response.body).toContain('Web fixture');
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(response.headers['x-content-type-options']).toBe('nosniff');
  });
  it.each([
    '/handoff', '/api/v1/me', '/agent/api/agents', '/internal', '/admin', '/h5', '/.env', '/assets/missing.js',
  ])('leaves %s outside the Web app', async url => {
    const response = await app.inject({ url, headers: { accept: 'text/html' } });
    expect(response.statusCode).toBe(404);
    expect(response.body).not.toContain('Web fixture');
  });
  it('caches fingerprinted assets and rejects mutation', async () => {
    const response = await app.inject('/assets/app-test.js');
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toContain('immutable');
    expect((await app.inject({ method: 'POST', url: '/' })).statusCode).toBe(404);
  });
  it.each(['live', 'ready'])('reports %s without backend dependencies', async status => {
    expect((await app.inject('/health/' + status)).json()).toEqual({
      success: true, data: { service: 'huahuo-web', status },
    });
  });
  it('requires a built entry point', async () => {
    await expect(buildWebServer({ root: join(root, 'assets'), logger: false })).rejects.toThrow();
  });
});
