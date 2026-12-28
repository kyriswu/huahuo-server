import { createHash, randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { AppConfig } from '../../config/config.js';
import { AliyunOssStorageAdapter } from '../../integrations/object-storage/aliyun-oss.js';
import { DomainError } from '../identity/store.js';

export type OriginalStore = Pick<AliyunOssStorageAdapter, 'config' | 'read' | 'putBuffer'>;

export function originalStore(config: AppConfig) {
  return config.storageAliyunOss && new AliyunOssStorageAdapter(config.storageAliyunOss);
}

export function checksum(bytes: Buffer) {
  return createHash('sha256').update(bytes).digest('hex');
}

export async function uploadOriginal(store: OriginalStore, id: string, mime: string, bytes: Buffer) {
  const digest = checksum(bytes);
  const key = `default-assets/${id}/${digest}`;
  try {
    await store.putBuffer(key, bytes, mime, 'inline', true);
  } catch (error) {
    // A previous run may have uploaded this immutable key before the DB commit.
    if (!(error instanceof Error && 'code' in error && error.code === 'FileAlreadyExists')) throw error;
  }
  const stream = await store.read(key, undefined, undefined, AbortSignal.timeout(30000));
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > bytes.length) throw new Error('DEFAULT_ORIGINAL_SIZE_MISMATCH');
    hash.update(chunk);
  }
  if (size !== bytes.length || hash.digest('hex') !== digest) throw new Error('DEFAULT_ORIGINAL_MISMATCH');
  return { key, digest, bucket: store.config.bucket };
}

export async function saveOriginal(tx: pg.PoolClient, store: OriginalStore | undefined, fileName: string, mime: string, bytes: Buffer) {
  if (!store) throw new DomainError(503, 'DEFAULT_ASSET_STORAGE_UNAVAILABLE');
  const id = randomUUID();
  const file = await uploadOriginal(store, id, mime, bytes).catch(() => {
    throw new DomainError(503, 'DEFAULT_ASSET_STORAGE_UNAVAILABLE');
  });
  await tx.query(`INSERT INTO default_content_asset_files(id,file_name,mime_type,oss_size_bytes,oss_sha256,oss_bucket,oss_key)
    VALUES($1,$2,$3,$4,$5,$6,$7)`, [id, fileName, mime, bytes.length, file.digest, file.bucket, file.key]);
  return id;
}
