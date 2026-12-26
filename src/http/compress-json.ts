import { gzip } from 'node:zlib';
import { promisify } from 'node:util';
import type { FastifyReply, FastifyRequest } from 'fastify';

const compress = promisify(gzip);
export function acceptsGzip(header = '') {
  return header.split(',').some(value => {
    const [name, ...parameters] = value.trim().toLowerCase().split(';');
    const quality = parameters.find(parameter => parameter.trim().startsWith('q='));
    return name?.trim() === 'gzip' && (!quality || Number(quality.trim().slice(2)) > 0);
  });
}

export async function compressLargeJson(req: FastifyRequest, reply: FastifyReply, payload: unknown) {
  if (reply.statusCode !== 200 || typeof payload !== 'string' || reply.hasHeader('Content-Encoding')) return payload;
  if (!/^application\/json(?:;|$)/i.test(String(reply.getHeader('Content-Type')))) return payload;
  const vary = String(reply.getHeader('Vary') ?? '').split(',').map(name => name.trim()).filter(Boolean);
  if (!vary.some(name => name === '*' || name.toLowerCase() === 'accept-encoding')) {
    reply.header('Vary', [...vary, 'Accept-Encoding'].join(', '));
  }
  if (!acceptsGzip(req.headers['accept-encoding'])) return payload;
  const size = Buffer.byteLength(payload);
  if (size < 2048) return payload;
  const compressed = await compress(payload, { level: 1 });
  if (compressed.length >= size) return payload;
  reply.header('Content-Encoding', 'gzip');
  return compressed;
}
