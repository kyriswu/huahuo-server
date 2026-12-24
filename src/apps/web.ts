import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import { access } from 'node:fs/promises';
import { join, resolve } from 'node:path';

export async function buildWebServer({root = resolve('dist/web-ui'), logger = true}:
  {root?: string; logger?: boolean} = {}) {
  await access(join(root, 'index.html'));
  const app = Fastify({logger, trustProxy: false, bodyLimit: 16 * 1024});
  app.addHook('onSend', async (_request, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff')
      .header('Content-Security-Policy', "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'")
      .header('Referrer-Policy', 'strict-origin-when-cross-origin');
  });
  await app.register(fastifyStatic, {
    root: join(root, 'assets'), prefix: '/assets/', dotfiles: 'ignore',
    index: false, immutable: true, maxAge: '1y',
  });
  for (const status of ['live', 'ready'] as const) {
    app.get(`/health/${status}`, () => ({success: true, data: {service: 'huahuo-web', status}}));
  }

  // Only registered pages fall back to the SPA. API and internal paths stay outside this service.
  for (const route of ['/', '/services']) {
    app.get(route, (_request, reply) =>
      reply.header('Cache-Control', 'no-store').sendFile('index.html', root, {cacheControl: false}));
  }
  return app;
}
