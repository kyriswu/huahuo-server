import { isClientLogUpload } from '../client-logs/archive.js';
import type { AssetSourceKind } from '../../contracts/asset-source-kind.js';
import { maxClipBytes } from '../../integrations/voiceprint/client.js';
import type { RecordingUpload } from '../recorder-sync/source.js';
import type pg from 'pg';
import type { AppConfig } from '../../config/config.js';
import { afterCommit, DomainError, type Scope } from '../identity/store.js';
import type { TemporaryUploadStore } from './temporary-uploads.js';

/** First business use atomically creates user-owned files and permanent occupancy. */
export class ResourceClaims {
 constructor(private readonly config:AppConfig,private readonly uploads:TemporaryUploadStore){}
 async lockAccount(tx:pg.PoolClient,scope:Scope):Promise<void>{
  if(!(await tx.query("SELECT id FROM users WHERE id=$1 AND status='active' AND deleted_at IS NULL FOR UPDATE",[scope.userId])).rowCount)throw new DomainError(401,'UNAUTHORIZED');
 }
 /** Validate a temporary upload against its issuing binding before acknowledging or claiming it. */
 async requireCompletedUpload(scope: Scope, id: string, recording?: RecordingUpload) {
  const receipt = await this.uploads.get(id);
  if (recording && (!receipt || (receipt.userId === scope.userId && receipt.expiresAt <= Date.now()))) {
   throw new DomainError(410, 'UPLOAD_TOKEN_EXPIRED');
  }
  if (recording && receipt?.userId === scope.userId && receipt.status !== 'completed') {
   throw new DomainError(409, 'UPLOAD_NOT_READY', false, { retryable: true });
  }
  if (!receipt || receipt.id !== id || receipt.userId !== scope.userId || receipt.status !== 'completed' ||
      receipt.expiresAt <= Date.now() || !receipt.object || receipt.object.uploadSessionId !== receipt.id ||
      receipt.object.bytes !== receipt.sizeBytes || !receipt.object.version ||
      receipt.object.contentType.split(';', 1)[0]!.trim().toLowerCase() !== receipt.mimeType.toLowerCase()) {
   throw new DomainError(404, 'RESOURCE_NOT_FOUND');
  }
  if (receipt.bindingId !== recording?.bindingId || receipt.recordingKey !== recording?.recordingKey ||
      (recording && !receipt.mimeType.startsWith('audio/'))) throw new DomainError(409, 'RECORDING_UPLOAD_MISMATCH');
  if (receipt.storageDriver !== 'aliyun-oss' || this.config.storageDriver !== 'aliyun-oss' ||
      receipt.storageBucket !== this.config.storageAliyunOss?.bucket) throw new DomainError(409, 'RESOURCE_STORAGE_MISMATCH');
  return receipt;
 }
 async ensure(tx:pg.PoolClient,scope:Scope,workspaceId:string|undefined,resourceIds:readonly string[], recording?: RecordingUpload, purpose?: 'voiceprint', sourceKind?: AssetSourceKind):Promise<void>{
  const ids=[...new Set(resourceIds.map(id=>id.toLowerCase()))].sort();if(!ids.length)return;
  if(ids.length>1000||ids.some(id=>!/^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/u.test(id)))throw new DomainError(400,'RESOURCE_IDS_INVALID');
  await this.lockAccount(tx,scope);
  if(workspaceId&&!(await tx.query("SELECT id FROM workspaces WHERE id=$1 AND user_id=$2 AND state='ready' FOR SHARE",[workspaceId,scope.userId])).rowCount)throw new DomainError(404,'WORKSPACE_NOT_FOUND');
  await tx.query(`WITH ordered AS MATERIALIZED(SELECT id FROM unnest($1::uuid[])x(id) ORDER BY id)
   SELECT pg_advisory_xact_lock(hashtextextended('storage-upload:'||id::text,0)) FROM ordered`,[ids]);
  const existing = (await tx.query<{ resource_id: string; user_id: string; status: string; private_sample: boolean }>(
   `SELECT resource_id,user_id,status,coalesce(meta->>'purpose'='voiceprint',false) AS private_sample
    FROM resources WHERE resource_id=ANY($1::uuid[]) ORDER BY resource_id FOR UPDATE`, [ids])).rows;
  if (existing.some(row => row.user_id !== scope.userId || row.status !== 'ready' || row.private_sample)) {
   throw new DomainError(404, 'RESOURCE_NOT_FOUND');
  }
  if (purpose && existing.length) throw new DomainError(409, 'VOICEPRINT_SAMPLE_ALREADY_CLAIMED');
  if(recording && existing.length)throw new DomainError(409,'RECORDING_UPLOAD_MISMATCH');
  const found=new Set(existing.map(row=>row.resource_id)),missing=ids.filter(id=>!found.has(id));if(!missing.length)return;
  const completed = await Promise.all(missing.map(id => this.requireCompletedUpload(scope, id, recording)));
  // A log claim may have committed while Redis cleanup is pending. Both claimants hold the same upload lock.
  const archives = completed.filter(isClientLogUpload).map(receipt => receipt.id);
  if (archives.length && (await tx.query('SELECT 1 FROM client_logs WHERE resource_id=ANY($1::uuid[]) LIMIT 1', [archives])).rowCount)
   throw new DomainError(409,'UPLOAD_ALREADY_CLAIMED');
  if(purpose && completed.some(receipt => !receipt.mimeType.startsWith('audio/')))throw new DomainError(400,'VOICEPRINT_AUDIO_INVALID');
  if(purpose && completed.some(receipt => receipt.sizeBytes>maxClipBytes))throw new DomainError(413,'VOICEPRINT_AUDIO_TOO_LARGE');
  const added = completed.reduce((sum, receipt) => sum + BigInt(receipt.sizeBytes), 0n);
  if(!(await tx.query(`UPDATE users SET storage_used_bytes=storage_used_bytes+$2::bigint
   WHERE id=$1 AND storage_used_bytes+storage_reserved_bytes+$2::bigint<=$3::bigint RETURNING id`,[scope.userId,added,this.config.storageQuotaBytes])).rowCount)throw new DomainError(409,'STORAGE_QUOTA_EXCEEDED');
  const claims = completed.map(receipt => {
   const origin = recording ? 'recorder_card' : receipt.sourceKind ?? sourceKind;
   return {
    id: receipt.id, name: receipt.fileName, mime: receipt.mimeType, bytes: receipt.sizeBytes,
    version: receipt.object!.version, driver: receipt.storageDriver, bucket: receipt.storageBucket,
    expires: new Date(receipt.expiresAt).toISOString(),
    meta: {
     ...(origin && {sourceKind: origin}),
     ...(purpose ? {purpose} : recording?.durationMs === undefined ? {} : {durationMs: recording.durationMs}),
    },
   };
  });
  await tx.query(`WITH claim AS MATERIALIZED (
    SELECT * FROM jsonb_to_recordset($2::jsonb) AS r(id uuid,name text,mime text,bytes bigint,
      version text,driver text,bucket text,expires timestamptz,meta jsonb)
   ), created AS (
    INSERT INTO resources(resource_id,user_id,file_name,mime_type,size_bytes,sha256,object_key,object_version,storage_driver,storage_bucket,status,meta)
    SELECT id,$1,name,mime,bytes,NULL,id,version,driver,bucket,'ready',meta FROM claim
    RETURNING resource_id
   ) INSERT INTO storage_reservations(reservation_id,user_id,resource_key,requested_bytes,confirmed_bytes,status,expires_at)
     SELECT gen_random_uuid(),$1,'resource:'||id,bytes,bytes,'confirmed',expires
     FROM claim JOIN created ON resource_id=id`, [scope.userId,JSON.stringify(claims)]);
  for (const receipt of completed) afterCommit(tx,()=>this.uploads.forget(receipt.id));
 }
}
