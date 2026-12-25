import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import { access } from 'node:fs/promises';
import { join, resolve } from 'node:path';

export async function buildH5Server({ root = resolve('dist/h5-ui'), logger = true }:
  { root?: string; logger?: boolean } = {}) {
  await access(join(root, 'index.html'));
  await access(join(root, 'knowledge-graph.html'));
  const app = Fastify({ logger, trustProxy: false, bodyLimit: 16 * 1024, requestTimeout: 15_000 });
  app.addHook('onSend', async (_request, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff')
      .header('Content-Security-Policy', "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'")
      .header('Referrer-Policy', 'strict-origin-when-cross-origin');
  });
  await app.register(fastifyStatic, {
    root: join(root, 'assets'), prefix: '/assets/', dotfiles: 'ignore', index: false,
    immutable: true, maxAge: '1y',
  });
  for (const status of ['live', 'ready'] as const) {
    app.get(`/health/${status}`, () => ({ success: true, data: { service: 'h5', status } }));
  }
  const index = (_request: unknown, reply: import('fastify').FastifyReply) => (
    reply.header('Cache-Control', 'no-store').sendFile('index.html', root, { cacheControl: false })
  );
  app.get('/', index);
  // Separate documents keep the demos' layouts and scripts out of the App entry pages.
  for (const page of ['membership', 'costs']) {
    for (const path of [`/${page}`, `/${page}/`]) {
      app.get(path, (_request, reply) => reply.header('Cache-Control', 'no-store')
        .header('X-Robots-Tag', 'noindex, nofollow')
        .sendFile(`${page}.html`, root, { cacheControl: false }));
    }
  }
  app.setNotFoundHandler((request, reply) => {
    let path: string;
    try { path = decodeURIComponent(new URL(request.url, 'http://localhost').pathname); }
    catch { return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND' } }); }
    if (['GET', 'HEAD'].includes(request.method) && request.headers.accept?.includes('text/html')
      && !/^\/(?:api|admin|internal|health|assets)(?:\/|$)/.test(path)
      && !path.split('/').some(part => part.includes('.'))) {
      if (path === '/knowledge-graph' || path === '/knowledge-graph/') {
        return reply.header('Cache-Control', 'no-store').sendFile('knowledge-graph.html', root, { cacheControl: false });
      }
      return index(request, reply);
    }
    return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND' } });
  });
  return app;
}
