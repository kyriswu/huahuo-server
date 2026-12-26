import { randomUUID } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import Fastify from 'fastify';
import { expect, it } from 'vitest';
import { compressLargeJson } from '../../src/http/compress-json.js';
import { registerContentAssetRoutes } from '../../src/modules/content-assets/routes.js';
import { registerSystemTagAdminRoutes } from '../../src/modules/system-tags/admin-routes.js';

it('preserves asset graph, title metadata, long asset detail and admin tags after gzip negotiation', async () => {
  const app = Fastify({ genReqId: () => 'compression-test' });
  const headers = {
    'x-huahuo-user-id': randomUUID(), 'x-huahuo-session-id': randomUUID(), 'x-huahuo-auth-method': 'bearer',
  };
  const nodes = Array.from({length: 100}, (_, i) => ({
    assetId: randomUUID(), title: '第' + i + '份资产 ' + randomUUID(), kind: 'creative', createdAt: new Date().toISOString(),
  }));
  const text = nodes.map(n => n.title).join('\n');
  registerContentAssetRoutes(app, {
    assetGraph: async () => ({scope: 'overview', nodes, edges: [], hasMore: false, nextCursor: null,
      edgesTruncated: false, nodesTruncated: false}),
    assetGraphAssets: async () => nodes,
    getContentAsset: async () => ({
      state: 'active', assetKind: 'creative', contentStatus: 'ready', resourceRefs: [], outlineSelection: null,
      parts: {raw: {partRevisionId: nodes[0].assetId, contentMarkdown: text}},
    }),
  }, {});
  const items = nodes.map(({assetId: id, title: name}, i) => ({
    id, name, parentId: null, path: [name], description: null, enabled: true, available: true, sortOrder: i,
    code: 'tag' + i, display: {featured: false, fontColor: null, icon: null, background: {small: null, large: null}},
  }));
  registerSystemTagAdminRoutes(app, {list: async () => ({items, revision: 'a'.repeat(64)})},
    {auth: async () => {}, csrf: async () => {}, scope: () => ({})});
  try {
    for (const url of ['/api/v1/asset-graph', '/api/v1/asset-graph?view=assets&ids=' + nodes[0].assetId,
      '/api/v1/content-assets/' + nodes[0].assetId, '/admin/api/v1/system-tags']) {
      const plain = await app.inject({url, headers});
      expect(plain.statusCode, url).toBe(200);
      expect(plain.headers['content-encoding']).toBeUndefined();
      const zipped = await app.inject({url, headers: {...headers, 'accept-encoding': 'br, gzip'}});
      expect(zipped.headers['content-encoding'], url).toBe('gzip');
      expect(zipped.headers['cache-control']).toBe('no-store');
      expect(zipped.headers.vary).toContain('Accept-Encoding');
      expect(zipped.rawPayload.length).toBeLessThan(plain.rawPayload.length);
      expect(Number(zipped.headers['content-length'])).toBe(zipped.rawPayload.length);
      expect(gunzipSync(zipped.rawPayload).equals(plain.rawPayload)).toBe(true);
    }
  } finally { await app.close(); }
});

it('skips small, excluded, encoded, non-JSON and error responses and preserves existing Vary', async () => {
  const app = Fastify();
  app.get('/:kind', {onSend: compressLargeJson}, async (req, reply) => {
    reply.header('Vary', 'Origin');
    const kind = req.params.kind;
    if (kind === 'text') return 'a'.repeat(3000);
    if (kind === 'error') reply.code(400);
    if (kind === 'encoded') reply.header('Content-Encoding', 'identity');
    return {text: '字'.repeat(kind === 'small' ? 500 : 1000)};
  });
  try {
    for (const kind of ['small', 'text', 'error', 'excluded', 'encoded', 'large']) {
      const headers = {'accept-encoding': kind === 'excluded' ? 'br, gzip;q=0' : 'gzip'};
      const response = await app.inject({url: '/' + kind, headers});
      expect(response.headers['content-encoding']).toBe(kind === 'large' ? 'gzip' : kind === 'encoded' ? 'identity' : undefined);
      if (kind === 'large') expect(response.headers.vary).toBe('Origin, Accept-Encoding');
    }
  } finally { await app.close(); }
});
