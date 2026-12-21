import { Type } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import { RegisterClientLog } from '../../contracts/client-logs.js';
import { ErrorSchema, success } from '../../contracts/envelope.js';
import { idempotent } from '../../lib/idempotency.js';
import { idempotencyKey } from '../identity/routes.js';
import { Envelope, Id, Strict } from '../identity/schemas.js';
import { afterCommit, assertScope, DomainError, lock, transaction, type Scope } from '../identity/store.js';
import { readTrustedScope } from '../identity/trusted-scope.js';
import { isClientLogUpload } from './archive.js';
import type { ResourceClaims } from '../storage/resource-claims.js';
import type { StorageService } from '../storage/service.js';

async function checkZipSignature(storage: StorageService, id: string, version: string) {
  // A bounded version-pinned read identifies ordinary and empty ZIP archives.
  // Archives are never expanded or parsed on the server.
  const data: Buffer[] = [];
  let size = 0;
  try {
    const stream = await storage.storage.read(id, { start: 0, end: 3 }, version, AbortSignal.timeout(5000));
    for await (const chunk of stream) {
      size += chunk.length;
      if (size > 4) throw new Error('OSS_RANGE_NOT_HONORED');
      data.push(chunk);
    }
  } catch (cause) {
    throw new DomainError(503, 'CLIENT_LOG_STORAGE_UNAVAILABLE', false, { cause, retryable: true });
  }
  const signature = Buffer.concat(data).toString('hex');
  if (signature !== '504b0304' && signature !== '504b0506') throw new DomainError(400, 'CLIENT_LOG_ZIP_REQUIRED');
}

export function registerClientLog(storage: StorageService, claims: ResourceClaims, scope: Scope, input: RegisterClientLog, key: string) {
  const id = input.resourceId.toLowerCase();
  return transaction(storage.pool, async tx => {
    await assertScope(tx, scope);
    return idempotent(tx, storage.config.appTokenSecret!, scope.userId, 'client-logs.register', key, input, async () => {
      await claims.lockAccount(tx, scope);
      await lock(tx, 'storage-upload:' + id);
      const previous = (await tx.query<{ log_id: string; log_date: string; user_id: string }>(
        'SELECT log_id,log_date::text,user_id FROM client_logs WHERE resource_id=$1', [id])).rows[0];
      if (previous) {
        if (previous.user_id !== scope.userId) throw new DomainError(404, 'RESOURCE_NOT_FOUND');
        if (previous.log_date !== input.logDate) throw new DomainError(409, 'CLIENT_LOG_DATE_CONFLICT');
        return { logId: previous.log_id };
      }
      const claimed = (await tx.query<{ user_id: string }>('SELECT user_id FROM resources WHERE resource_id=$1', [id])).rows[0];
      if (claimed) {
        if (claimed.user_id !== scope.userId) throw new DomainError(404, 'RESOURCE_NOT_FOUND');
        throw new DomainError(409, 'UPLOAD_ALREADY_CLAIMED');
      }
      const receipt = await claims.requireCompletedUpload(scope, id);
      if (!isClientLogUpload(receipt) || receipt.sizeBytes < 4)
        throw new DomainError(400, 'CLIENT_LOG_ZIP_REQUIRED');
      await checkZipSignature(storage, id, receipt.object!.version);
      const { rows } = await tx.query<{ logId: string }>(`
        INSERT INTO client_logs(resource_id,user_id,log_date,uploaded_at,file_name,size_bytes,storage_bucket,object_version,expires_at,cleanup_after)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,now()+interval '30 days',now()+interval '30 days')
        RETURNING log_id AS "logId"`, [id, scope.userId, input.logDate, new Date(receipt.completedAt ?? Date.now()),
        receipt.fileName, receipt.sizeBytes, receipt.storageBucket, receipt.object!.version]);
      afterCommit(tx, () => storage.uploads.forget(id));
      return rows[0]!;
    }, 30 * 86400);
  });
}

export function registerClientLogRoute(app: FastifyInstance, storage: StorageService, claims: ResourceClaims) {
  app.post<{ Body: RegisterClientLog }>('/api/v1/client-logs', {
    schema: { body: RegisterClientLog, querystring: Type.Object({}, Strict),
      response: { 200: Envelope(Type.Object({ logId: Id })), 400: ErrorSchema, 401: ErrorSchema,
        404: ErrorSchema, 409: ErrorSchema, 503: ErrorSchema } },
  }, async (req, reply) => {
    const scope = readTrustedScope(req.headers, req.id);
    const data = await registerClientLog(storage, claims, scope, req.body, idempotencyKey(req, 'required')!);
    return reply.header('Cache-Control', 'no-store').send(success(data, req.id));
  });
}
