import { Type } from '@sinclair/typebox';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { ClientLogPage, ClientLogQuery, type ClientLogItem } from '../../contracts/client-logs.js';
import { ErrorSchema, success } from '../../contracts/envelope.js';
import type { AppConfig } from '../../config/config.js';
import type { AdminRouteGuard } from '../admin/routes.js';
import { DomainError } from '../identity/store.js';
import { Envelope, Id, Strict } from '../identity/schemas.js';
import { storageFor, type StoragePort } from '../storage/port.js';

const pageSize = 30;

async function list(pool: pg.Pool, query: ClientLogQuery): Promise<ClientLogPage> {
  if (Boolean(query.before) !== Boolean(query.beforeId) || (query.from && query.to && query.from > query.to))
    throw new DomainError(400, 'CLIENT_LOG_FILTER_INVALID');
  const values: string[] = [];
  const bind = (value: string) => '$' + values.push(value);
  const filters = ['expires_at > now()'];
  if (query.userId) filters.push('user_id=' + bind(query.userId));
  if (query.from) filters.push('log_date>=' + bind(query.from));
  if (query.to) filters.push('log_date<=' + bind(query.to));
  if (query.before && query.beforeId)
    filters.push(`(uploaded_at,log_id)<(${bind(query.before)}::timestamptz,${bind(query.beforeId)}::uuid)`);
  const { rows } = await pool.query<ClientLogItem>(`
    SELECT log_id AS "logId",user_id AS "userId",
           (SELECT i.subject_masked FROM user_identities i
             WHERE i.user_id=l.user_id AND i.provider='phone' AND i.verified_at IS NOT NULL
             ORDER BY i.created_at,i.id LIMIT 1) AS "phoneMasked",
           log_date::text AS "logDate",
           to_char(uploaded_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "uploadedAt",
           size_bytes::float8 AS "sizeBytes"
      FROM client_logs l WHERE ${filters.join(' AND ')}
     ORDER BY uploaded_at DESC,log_id DESC LIMIT ${pageSize + 1}`, values);
  return { items: rows.slice(0, pageSize), hasMore: rows.length > pageSize };
}

export function registerClientLogAdmin(app: FastifyInstance, pool: pg.Pool, config: AppConfig,
  guard: Pick<AdminRouteGuard, 'auth' | 'scope'>, storage?: StoragePort) {
  const auth = async (req: FastifyRequest) => {
    await guard.auth(req);
    const admin = guard.scope(req);
    if (admin.role !== 'superadmin' && !admin.canReadClientLogs) throw new DomainError(403, 'ADMIN_FORBIDDEN');
  };
  const errors = { 400: ErrorSchema, 401: ErrorSchema, 403: ErrorSchema, 404: ErrorSchema, 503: ErrorSchema };
  app.get<{ Querystring: ClientLogQuery }>('/admin/api/v1/client-logs', { preHandler: auth,
    schema: { querystring: ClientLogQuery, response: { 200: Envelope(ClientLogPage), ...errors } } }, async (req, reply) =>
    reply.header('Cache-Control', 'private, no-store').send(success(await list(pool, req.query), req.id)));
  app.get<{ Params: { logId: string } }>('/admin/api/v1/client-logs/:logId/download', { preHandler: auth,
    schema: { params: Type.Object({ logId: Id }, Strict), querystring: Type.Object({}, Strict), response: errors } }, async (req, reply) => {
    const { rows: [log] } = await pool.query<{
      resource_id: string; storage_bucket: string; object_version: string; size_bytes: string; log_date: string;
    }>('SELECT resource_id,storage_bucket,object_version,size_bytes,log_date::text FROM client_logs WHERE log_id=$1 AND expires_at>now()', [req.params.logId]);
    if (!log) throw new DomainError(404, 'CLIENT_LOG_NOT_FOUND');
    if (config.storageDriver !== 'aliyun-oss' || config.storageAliyunOss?.bucket !== log.storage_bucket)
      throw new DomainError(503, 'CLIENT_LOG_STORAGE_UNAVAILABLE');
    storage ??= storageFor(config);
    const file = await storage.read(log.resource_id, undefined, log.object_version, AbortSignal.timeout(300_000))
      .catch(cause => { throw new DomainError(503, 'CLIENT_LOG_STORAGE_UNAVAILABLE', false, { cause, retryable: true }); });
    return reply.header('Cache-Control', 'private, no-store').header('X-Content-Type-Options', 'nosniff')
      .header('Content-Disposition', `attachment; filename="client-log-${log.log_date}-${req.params.logId}.zip"`)
      .header('Content-Length', log.size_bytes).type('application/zip').send(file);
  });
}
