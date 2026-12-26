import type pg from 'pg';
import { randomUUID } from 'node:crypto';
import { transaction } from '../identity/store.js';
import { event, enqueueIntent, newTaskMaxAttempts } from '../tasks/model.js';
import type { Attempt, TaskEngine } from '../tasks/engine.js';
import type { TaskRow } from '../tasks/model.js';
import type { StoragePort } from './port.js';
import {resolveTraceId} from '../../lib/trace.js';
import type { AppConfig } from '../../config/config.js';
import { lockOwnedAttemptTx } from '../tasks/lifecycle.js';
export async function storageJob(tx:pg.PoolClient,user:string,workspace:string|null,operation:'delete',target:string){
 const source=await tx.query('SELECT 1 FROM resources WHERE resource_id=$1 AND user_id=$2 FOR SHARE',[target,user]);
 if(!source.rowCount)throw new Error('STORAGE_TARGET_NOT_FOUND');
 const id=randomUUID();await tx.query("INSERT INTO tasks(id,user_id,workspace_id,kind,queue,state,trace_id,max_attempts) VALUES($1,$2,$3,$4,'maintenance','queued',$5,$6)",[id,user,workspace,`storage.${operation}`,resolveTraceId(),newTaskMaxAttempts()]);
 await tx.query('INSERT INTO storage_jobs(task_id,resource_id,operation) VALUES($1,$2,$3)',[id,target,operation]);await enqueueIntent(tx,id);await event(tx,id);return id;
}

class StorageDeleteError extends Error {
 constructor(readonly code:string,readonly retryable=false,options?:ErrorOptions){super(code,options);}
}

function objectDeleteError(error:unknown) {
 const provider=error as {status?:number;statusCode?:number;$metadata?:{httpStatusCode?:number};message?:string;code?:string;retryable?:boolean}|null;
 const status=provider?.status??provider?.statusCode??provider?.$metadata?.httpStatusCode;
 const retryable=provider?.retryable!==false && !(typeof provider?.message==='string'&&provider.message.startsWith('STORAGE_VERSION_'))
  && !['NoSuchVersion','NoSuchBucket','AccessDenied','InvalidArgument'].includes(provider?.code??'')
  && (status===undefined||status<=0||status===408||status===429||status>=500);
 return new StorageDeleteError(retryable?'STORAGE_DELETE_UNAVAILABLE':'STORAGE_DELETE_REJECTED',retryable,{cause:error});
}

/** The task is locked by the administrator. A deleting resource cannot acquire references. */
export async function canRecoverStorageDelete(tx:pg.PoolClient,task:TaskRow) {
 if(task.kind!=='storage.delete'||task.external_state!=='none'||!task.user_id||task.reservation_id
   ||!['failed','cancelled'].includes(task.state))return false;
 const {rows:[job]}=await tx.query<{completed_at:Date|null;resource_id:string|null;recoverable:boolean}>(`
  SELECT j.completed_at,r.resource_id,
   coalesce(r.user_id=$2 AND r.status='deleting' AND r.reference_count=0
    AND NOT EXISTS(SELECT 1 FROM resource_refs rr WHERE rr.resource_id=j.resource_id),false) AS recoverable
  FROM storage_jobs j LEFT JOIN resources r ON r.resource_id=j.resource_id
  WHERE j.task_id=$1 AND j.operation='delete' AND j.resource_id IS NOT NULL`,[task.id,task.user_id]);
 if(!job)return false;
 if(job.completed_at)return job.resource_id===null;
 // Old workers reported object errors generically. An audited retry still runs
 // the current resource and object-version checks before touching storage.
 return job.recoverable && (task.state==='cancelled'||(task.retryable&&
  ['STORAGE_DELETE_UNAVAILABLE','STORAGE_LEASE_LOST','ATTEMPTS_EXHAUSTED','TASK_EXECUTION_FAILED'].includes(task.error_code??'')));
}
/** All effects are immutable/idempotent. Only the active durable task lease can publish state changes. */
export class StorageJobs {
 constructor(readonly pool:pg.Pool,readonly storage:StoragePort,readonly config:AppConfig){}
 async execute(a:Attempt,engine:TaskEngine){
 const j=(await this.pool.query(`SELECT j.* FROM storage_jobs j JOIN tasks t ON t.id=j.task_id
  WHERE j.task_id=$1 AND t.user_id=$2`,[a.task.id,a.task.user_id])).rows[0];if(!j)throw new StorageDeleteError('STORAGE_JOB_NOT_FOUND');
 if(j.operation!=='delete'||a.task.kind!=='storage.delete')throw new StorageDeleteError('STORAGE_OPERATION_INVALID');
 if(j.completed_at)return engine.finish(a,String(j.resource_id),0);
 const s=(await this.pool.query('SELECT * FROM resources WHERE resource_id=$1',[j.resource_id])).rows[0];if(!s||s.user_id!==a.task.user_id)throw new StorageDeleteError('STORAGE_TARGET_NOT_FOUND');
 await transaction(this.pool,async tx=>{
  if(!await this.fence(tx,a))throw new StorageDeleteError('STORAGE_LEASE_LOST',true);
  const locked=(await tx.query('SELECT status,reference_count,object_version FROM resources WHERE resource_id=$1 FOR UPDATE',[s.resource_id])).rows[0];
  if(!locked||locked.status!=='deleting'||BigInt(locked.reference_count)!==0n||(await tx.query('SELECT 1 FROM resource_refs WHERE resource_id=$1',[s.resource_id])).rowCount)throw new StorageDeleteError('RESOURCE_REFERENCED');
  if(locked.object_version!==s.object_version)throw new StorageDeleteError('RESOURCE_STORAGE_MISMATCH');
 });
  const defaultOriginal=s.storage_driver==='postgres' && s.default_asset_file_id!==null;
  const bucket=this.config.storageDriver==='aliyun-oss'?this.config.storageAliyunOss?.bucket:this.config.storageDriver==='s3'?this.config.storageS3?.bucket:null;
  if(!defaultOriginal&&(s.storage_driver!==this.config.storageDriver||s.storage_bucket!==bucket))throw new StorageDeleteError('RESOURCE_STORAGE_MISMATCH');
  // A deleting resource cannot acquire new references. No transaction or task
  // row lock is held across the object-storage request and lease heartbeats.
  if(!defaultOriginal){
   try{await this.storage.remove(s.object_key,s.object_version);}
   catch(error){throw objectDeleteError(error);}
  }
  // The deletion receipt and the task result must commit together, including on
  // the final attempt. Account locking precedes the engine's task fence.
  return engine.finish(a,String(j.resource_id),0,async tx=>{
   if((await tx.query('SELECT completed_at FROM storage_jobs WHERE task_id=$1 FOR UPDATE',[a.task.id])).rows[0]?.completed_at)return;
   const changed=await tx.query(`DELETE FROM resources r WHERE resource_id=$1 AND user_id=$2 AND status='deleting' AND reference_count=0
    AND object_version=$3 AND NOT EXISTS(SELECT 1 FROM resource_refs rr WHERE rr.resource_id=r.resource_id) RETURNING resource_id`,[s.resource_id,s.user_id,s.object_version]);
   if(changed.rowCount!==1)throw new StorageDeleteError('RESOURCE_REFERENCE_COUNT_INCONSISTENT');
    await tx.query('DELETE FROM chat_attachment_contents WHERE user_id=$1 AND resource_id=$2',[s.user_id,s.resource_id]);
    if(!defaultOriginal){
     const released=await tx.query<{confirmed_bytes:string}>("UPDATE storage_reservations SET status='released',updated_at=now() WHERE user_id=$1 AND resource_key=$2 AND status='confirmed' RETURNING confirmed_bytes",[s.user_id,`resource:${s.resource_id}`]);
     if(released.rowCount!==1)throw new StorageDeleteError('STORAGE_USAGE_INCONSISTENT');
     const counted=await tx.query('UPDATE users SET storage_used_bytes=storage_used_bytes-$2::bigint WHERE id=$1 AND storage_used_bytes>=$2::bigint RETURNING id',[s.user_id,released.rows[0]!.confirmed_bytes]);
     if(!counted.rowCount)throw new StorageDeleteError('STORAGE_USAGE_INCONSISTENT');
    }
   await tx.query('UPDATE storage_jobs SET completed_at=now() WHERE task_id=$1',[a.task.id]);
  },async tx=>{await tx.query('SELECT id FROM users WHERE id=$1 FOR UPDATE',[s.user_id]);});
 }
 private async fence(tx:pg.PoolClient,a:Attempt){return Boolean(await lockOwnedAttemptTx(tx,a));}
}
