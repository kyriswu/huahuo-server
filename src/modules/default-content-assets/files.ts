import { originalStore } from './originals.js';
import type pg from 'pg';
import type { FastifyInstance } from 'fastify';
import { Type } from '@sinclair/typebox';
import type { AppConfig } from '../../config/config.js';
import { PUBLIC_API_PREFIX } from '../../http/public-api.js';
import { constantEqual, mac } from '../identity/crypto.js';
import { Id, Strict } from '../identity/schemas.js';
import { DomainError } from '../identity/store.js';

const filePath = '/default-asset-files';
function signature(config: AppConfig, resourceId: string, expires: number) {
  return mac(config.appTokenSecret!, JSON.stringify(['default-asset-file', resourceId, expires]));
}

/** The existing resource playback endpoint admits the owner before minting this URL. */
export function defaultAssetFileUrl(config: AppConfig, resourceId: string, expires: number) {
  const url = new URL(`${PUBLIC_API_PREFIX}${filePath}/${resourceId}`, config.appPublicBaseUrl);
  url.searchParams.set('expires', String(expires));
  url.searchParams.set('signature', signature(config, resourceId, expires));
  return url.href;
}

function byteRange(header: string, size: number) {
  const match = /^bytes=(\d*)-(\d*)$/u.exec(header);
  if (!match || (!match[1] && !match[2])) return;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= size || end < start) return;
  return { start, end };
}

export function registerDefaultAssetFileRoutes(app: FastifyInstance, pool: pg.Pool, config: AppConfig) {
  const store = originalStore(config);
  app.get<{ Params: { resourceId: string }; Querystring: { expires: number; signature: string } }>(`${filePath}/:resourceId`, {
    schema: {
      params: Type.Object({ resourceId: Id }, Strict),
      querystring: Type.Object({ expires: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }), signature: Type.String({ pattern: '^[a-f0-9]{64}$' }) }, Strict),
    },
  }, async (req, reply) => {
    const { resourceId } = req.params;
    const { expires, signature: supplied } = req.query;
    if (expires <= Date.now() || !constantEqual(supplied, signature(config, resourceId, expires))) {
      throw new DomainError(403, 'RESOURCE_LINK_EXPIRED');
    }
    const { rows: [file] } = await pool.query<{ file_name: string; mime_type: string; file_bytes: Buffer | null; size_bytes: number; oss_key: string; oss_bucket: string }>(`SELECT f.file_name,f.mime_type,f.file_bytes,coalesce(f.oss_size_bytes,f.size_bytes) AS size_bytes,f.oss_key,f.oss_bucket
      FROM resources r JOIN default_content_asset_files f ON f.id=r.default_asset_file_id
      JOIN users u ON u.id=r.user_id AND u.status='active' AND u.deleted_at IS NULL
      WHERE r.resource_id=$1 AND r.status='ready' AND r.reference_count>0`, [resourceId]);
    if (!file) throw new DomainError(404, 'RESOURCE_NOT_FOUND');
    const size = file.size_bytes;
    reply.type(file.mime_type).header('Cache-Control', 'private, no-store').header('X-Content-Type-Options', 'nosniff')
      .header('Accept-Ranges', 'bytes').header('Content-Disposition', `inline; filename="${file.file_name.replace(/[^A-Za-z0-9._-]/gu,'_')}"`);
    const range = req.headers.range ? byteRange(req.headers.range, size) : undefined;
    if (req.headers.range && !range) return reply.code(416).header('Content-Range', `bytes */${size}`).send();
    if (range) reply.code(206).header('Content-Range', `bytes ${range.start}-${range.end}/${size}`);
    // Only legacy rows awaiting the verified backfill have inline bytes.
    if (file.file_bytes) return reply.send(range ? file.file_bytes.subarray(range.start, range.end + 1) : file.file_bytes);
    if (!store || store.config.bucket !== file.oss_bucket) throw new DomainError(503, 'DEFAULT_ASSET_STORAGE_UNAVAILABLE');
    const stream = await store.read(file.oss_key, range, undefined, AbortSignal.timeout(30000)).catch(() => {
      throw new DomainError(503, 'DEFAULT_ASSET_STORAGE_UNAVAILABLE');
    });
    return reply.header('Content-Length', range ? range.end - range.start + 1 : size).send(stream);
  });
}
