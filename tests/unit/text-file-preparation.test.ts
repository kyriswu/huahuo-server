import type pg from 'pg';
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../../src/config/config.js';
import { env } from '../helpers.js';
import { validateSourceUri } from '../../src/modules/rag/document-preparation.js';
import { ProcessingNodes } from '../../src/modules/processing-nodes/service.js';

const configuration = () => {
  const config = loadConfig('worker', { ...env, RAG_PROVIDER_MODE: 'disabled', RAG_SOURCE_ALLOWED_HOSTS: 'files.example' });
  config.rag.enabled = true;
  return config;
};

describe('external parser URL validation', () => {
  it('understands signed TTL dates and rejects expired or malformed sources before dispatch', () => {
    const config = configuration();
    const date = new Date().toISOString().replace(/[-:]/gu, '').replace(/\.\d{3}Z$/u, 'Z');
    expect(validateSourceUri(`https://files.example/a?X-Amz-Date=${date}&X-Amz-Expires=1800`, config).hostname).toBe('files.example');
    expect(() => validateSourceUri('https://files.example/a?X-Tos-Date=20000101T000000Z&X-Tos-Expires=1800', config)).toThrow('RAG_SOURCE_URL_EXPIRED');
    expect(() => validateSourceUri('https://files.example/a?Expires=1', config)).toThrow('RAG_SOURCE_URL_EXPIRED');
    expect(() => validateSourceUri('https://person:password@files.example/a', config)).toThrow('RAG_SOURCE_URL_INVALID');
    expect(() => validateSourceUri('file:///private.txt', config)).toThrow('RAG_SOURCE_URL_INVALID');
    expect(() => validateSourceUri('https://files.example.attacker.test/source.txt', config)).toThrow('RAG_SOURCE_HOST_NOT_ALLOWED');
  });

  it('accepts valid OSS V4 URLs and rejects expired or incomplete signatures', () => {
    const config = configuration(), date = new Date().toISOString().replace(/[-:]/gu, '').replace(/\.\d{3}Z$/u, 'Z');
    const query = `x-oss-signature-version=OSS4-HMAC-SHA256&x-oss-date=${date}&x-oss-expires=1800`;
    expect(validateSourceUri(`https://files.example/a?${query}`, config).hostname).toBe('files.example');
    for (const parameters of [
      'x-oss-date=20000101T000000Z&x-oss-expires=1800',
      `x-oss-date=${date}&x-oss-expires=0`, `x-oss-date=${date}&x-oss-expires=invalid`,
      `x-oss-date=${date}`, 'x-oss-expires=1800', 'x-oss-signature-version=OSS4-HMAC-SHA256',
    ]) expect(() => validateSourceUri(`https://files.example/a?${parameters}`, config)).toThrow('RAG_SOURCE_URL_EXPIRED');
  });

});

describe('external parser admission', () => {
  it('reports an unavailable node before invoking a parser when the registered catalog is empty', async () => {
    const query = vi.fn(async () => ({ rowCount: 0, rows: [] }));
    const tx = Object.assign(new EventEmitter(), { query, release: vi.fn() });
    const pool = { connect: vi.fn(async () => tx) } as unknown as pg.Pool;
    const factory = vi.fn(), execute = vi.fn();
    const nodes = new ProcessingNodes(pool, configuration(), factory);
    await expect(nodes.withNode('document', { requestId: 'file-request', fingerprint: 'a'.repeat(64) }, execute))
      .rejects.toMatchObject({ statusCode: 503, code: 'PROCESSING_NODE_UNAVAILABLE' });
    expect(query).toHaveBeenCalledWith('ROLLBACK');
    expect(factory).not.toHaveBeenCalled(); expect(execute).not.toHaveBeenCalled();
    await nodes.close();
  });
});
