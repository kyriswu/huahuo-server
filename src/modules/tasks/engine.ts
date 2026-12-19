import type pg from 'pg';
import { randomUUID } from 'node:crypto';
import { transaction } from '../identity/store.js';
import { queues, type QueueName, type TaskRow, event, enqueueIntent, retryDelay } from './model.js';
import { continuationTaskSql, releasedLeaseSql, runnableTaskSql, type WorkerDeliveryPolicy } from './delivery-policy.js';
import type { Attempt, TaskFailure, TaskResolver, TaskStepOutcome } from './execution.js';
import { withApplicationMetrics, type TaskMetrics, type TaskResult } from '../../plugins/metrics.js';
import { finalizeTaskTx, lockOwnedAttemptTx } from './lifecycle.js';
import { finalizeUnsuccessfulTaskTx, type FinalizeUnsuccessfulTask } from './reservations.js';
import type { BillingService } from '../billing/service.js';

export type { Attempt, TaskStepOutcome } from './execution.js';
export interface TaskEngineOptions {
 billing?: Pick<BillingService,'commitReservationTx'>;
 metrics?: TaskMetrics;
 delivery?: WorkerDeliveryPolicy;
 resolveTask?: TaskResolver;
 finalizeFailure?: FinalizeUnsuccessfulTask;
 finalizeSuccess?: typeof finalizeTaskTx;
}

interface TaskHandoff {
 state: 'waiting_external' | 'cancel_requested';
 delayMs: number;
}

export class TaskEngine {
 constructor(readonly pool:pg.Pool,readonly leaseMs=15000,private readonly options:TaskEngineOptions={}){}
 runTransaction<T>(operation:(tx:pg.PoolClient)=>Promise<T>){return withApplicationMetrics(this.options.metrics,()=>transaction(this.pool,operation));}
 private recordAttempt(kind:string,result:TaskResult){try{this.options.metrics?.recordTaskAttempt(kind,result);}catch{/* Diagnostics cannot replace a committed attempt result. */}}
 async claim(id:string,owner:string,queue:QueueName):Promise<Attempt|null>{
  const delivery=this.options.delivery;
  return this.runTransaction(async tx=>{
   const {rows:[row]}=await tx.query<TaskRow>(`SELECT t.* FROM tasks t WHERE t.id=$1 AND t.available_at<=now()
    AND t.queue=$2 AND (${delivery?.supportedKinds??'true'})
    AND ((${runnableTaskSql}) OR (${releasedLeaseSql} AND ${continuationTaskSql(delivery?.continuations)}))
    FOR UPDATE`,[id,queue]);
   return row?this.claimLocked(tx,row,owner):null;
  });
 }

 /** The caller holds this task row lock after checking its delivery eligibility. */
 async claimLocked(tx:pg.PoolClient,t:TaskRow,owner:string):Promise<Attempt|null>{
  const id=t.id;
  // An explicit failure retry spends budget even if it retains an external reference.
  const continuation=t.state!=='retry_scheduled'&&this.options.delivery?.resumesAttempt(t);
  if(!continuation&&t.attempt_no-t.resume_count>=t.max_attempts){await (this.options.finalizeFailure??finalizeUnsuccessfulTaskTx)(tx,t,{state:'failed',errorCode:'ATTEMPTS_EXHAUSTED',retryable:true});return null;}
  // Claiming the task consumes its outstanding wake-up, even if the Scheduler
  // has not acknowledged it. A later retry or continuation needs its own job ID.
  const updated=await tx.query<TaskRow>(`WITH claimed AS (
   UPDATE tasks SET state='running',attempt_no=attempt_no+1,resume_count=resume_count+$4,version=version+1,
    lease_owner=$2,lease_until=clock_timestamp()+$3*interval '1 millisecond' WHERE id=$1 RETURNING *
  ), consumed AS (
   UPDATE task_outbox o SET status='superseded' FROM claimed t
   WHERE o.task_id=t.id AND t.queue=ANY($5::text[]) AND o.status IN ('pending','delivering')
  ) SELECT * FROM claimed`,[id,owner,this.leaseMs,continuation?1:0,queues]);
  const task=updated.rows[0]!;await tx.query("INSERT INTO task_attempts(task_id,attempt_no,version,owner,state) VALUES($1,$2,$3,$4,'running')",[id,task.attempt_no,task.version,owner]);await event(tx,id);
  return {task,owner,version:task.version,attempt:task.attempt_no};
 }
 async heartbeat(a:Attempt){if(a.signal?.aborted)return false;const r=await (a.heartbeatClient ?? this.pool).query(`WITH locked AS MATERIALIZED (
  SELECT id,lease_owner,version,attempt_no,state,lease_until FROM tasks WHERE id=$1 FOR UPDATE
 ) UPDATE tasks t SET lease_until=clock_timestamp()+$5*interval '1 millisecond' FROM locked l
 WHERE t.id=l.id AND l.lease_owner=$2 AND l.version=$3 AND l.attempt_no=$4
  AND l.state='running' AND l.lease_until>clock_timestamp()`,[a.task.id,a.owner,a.version,a.attempt,this.leaseMs]);return r.rowCount===1;}
 async finish(a:Attempt,digest:string,byteCount:number,apply?:(tx:pg.PoolClient)=>Promise<void>){const applied=await this.runTransaction(async tx=>{
  const t=await lockOwnedAttemptTx(tx,a);if(!t)return false;
  if(apply)await apply(tx);
  if(a.beforeCommit)await a.beforeCommit(tx);
  const resultId=randomUUID();await tx.query('INSERT INTO task_results(id,task_id,attempt_no,digest,byte_count) VALUES($1,$2,$3,$4,$5)',[resultId,t.id,a.attempt,digest,byteCount]);
  await tx.query("UPDATE task_attempts SET state='succeeded',finished_at=now() WHERE task_id=$1 AND attempt_no=$2",[t.id,a.attempt]);
  await (this.options.finalizeSuccess??finalizeTaskTx)(tx,t,{state:'succeeded',resultId},async()=>{
   if(t.reservation_id){
    if(!this.options.billing)throw new Error('BILLING_NOT_CONFIGURED');
    await this.options.billing.commitReservationTx(tx,t.reservation_id,{userId:t.user_id,taskId:t.id});
   }
  });return true;
 });a.stepOutcome=applied?'recorded':'stale';if(applied)this.recordAttempt(a.task.kind,'success');return applied;}
 async fail(a:Attempt,code:string,retryable:boolean,retryAfterMs?:number,settledReference?:string){
  if(a.signal?.aborted){a.stepOutcome='stale';return false;}
  const binding=this.options.resolveTask?.(a.task.kind);
  if(binding?.fail){
   const handled=await binding.fail(a,code,retryable,this);
   if(handled!==undefined)return handled;
  }
  const outcome=await this.runTransaction(async tx=>{
   const task=await lockOwnedAttemptTx(tx,a);
   if(!task)return {applied:false,result:null,stepOutcome:'stale' as const};
   // Settle a definite provider response and the failed attempt under the same lease.
   if(settledReference && task.external_reference===settledReference){
    await tx.query("UPDATE tasks SET external_state='none' WHERE id=$1",[task.id]);
    task.external_state='none';
   }
   const used=task.attempt_no-task.resume_count;
   const retry=retryable&&used<task.max_attempts&&task.external_state==='none';
   let delay=retryDelay(used);
   if(retry&&typeof retryAfterMs==='number'&&retryAfterMs>delay&&Number.isSafeInteger(retryAfterMs)
      &&Number.isFinite(new Date(Date.now()+retryAfterMs).getTime()))delay=retryAfterMs;
   const failure:TaskFailure={state:task.external_state!=='none'?'reconciling':retry?'retry_scheduled':'failed',code,retryable};
   await tx.query("UPDATE task_attempts SET state='failed',error_code=$3,finished_at=now() WHERE task_id=$1 AND attempt_no=$2",[task.id,a.attempt,code]);
   if(binding?.afterFailedAttempt)await binding.afterFailedAttempt(tx,task,failure);
   if(failure.state==='failed'){
    await (this.options.finalizeFailure??finalizeUnsuccessfulTaskTx)(tx,task,{state:failure.state,errorCode:failure.code,retryable:failure.retryable});
   }else{
    await tx.query(`UPDATE tasks SET state=$2,error_code=$3,retryable=$4,lease_until=NULL,lease_owner=NULL,version=version+1,
     available_at=now()+$5*interval '1 millisecond' WHERE id=$1`,[task.id,failure.state,failure.code,failure.retryable,delay]);
    if(retry)await enqueueIntent(tx,task.id,delay);
    await event(tx,task.id);
   }
   const stepOutcome:TaskStepOutcome=failure.state==='failed'?'recorded':failure.state==='waiting_external'?'retry_scheduled':failure.state;
   return {applied:true,result:failure.state==='reconciling'?null:'failure' as const,stepOutcome};
  });
  a.stepOutcome=outcome.stepOutcome;
  if(outcome.result)this.recordAttempt(a.task.kind,outcome.result);
  return outcome.applied;
 }

 /** A domain that already owns a terminal failure can apply it under the same lease fence. */
 async recordOwnedFailure(a:Attempt,apply:(tx:pg.PoolClient,task:TaskRow)=>Promise<void>){
  const applied=await this.runTransaction(async tx=>{
   const task=await lockOwnedAttemptTx(tx,a);
   if(!task)return false;
   await apply(tx,task);
   return true;
  });
  a.stepOutcome=applied?'recorded':'stale';
  if(applied)this.recordAttempt(a.task.kind,'failure');
  return applied;
 }
 // Future provider adapters must record intent BEFORE the external call. Recovery never resubmits it.
 async markExternal(a:Attempt,reference:string|null){return this.runTransaction(async tx=>{
  if(!await lockOwnedAttemptTx(tx,a))return false;
  await tx.query("UPDATE tasks SET external_state='unknown',external_reference=$2 WHERE id=$1",[a.task.id,reference]);return true;
 });}
 async waitingExternal(a:Attempt,reference:string){return this.runTransaction(async tx=>{
  if(!await lockOwnedAttemptTx(tx,a))return false;
  await tx.query("UPDATE tasks SET state='waiting_external',external_state='submitted',external_reference=$2,lease_owner=NULL,lease_until=NULL,version=version+1 WHERE id=$1",[a.task.id,reference]);
  await tx.query("UPDATE task_attempts SET state='waiting_external',finished_at=now() WHERE task_id=$1 AND attempt_no=$2",[a.task.id,a.attempt]);await event(tx,a.task.id);return true;
 });}
 async defer(a:Attempt,delayMs:number,prepare?:(tx:pg.PoolClient,task:TaskRow)=>Promise<TaskHandoff|undefined>){
  const deferred=await this.runTransaction(async tx=>{
   const {rows:[task]}=await tx.query<TaskRow>(`WITH locked AS MATERIALIZED (
    SELECT * FROM tasks WHERE id=$1 FOR UPDATE
   ) SELECT * FROM locked WHERE lease_owner=$2 AND attempt_no=$3 AND lease_until>clock_timestamp()`,[a.task.id,a.owner,a.attempt]);
   if(!task)return false;
   // A cancelled parser may release its existing receipt to the next attempt.
   // Any other locally abandoned attempt must stay fenced after a clock change.
   if(a.signal?.aborted&&!(prepare&&task.state==='cancel_requested'&&task.version>a.version))return false;
   const handoff=prepare?await prepare(tx,task):
    task.state==='running'&&task.version===a.version?{state:'waiting_external',delayMs}:undefined;
   if(!handoff)return false;
   await tx.query(`UPDATE tasks SET state=$3,lease_until=NULL,lease_owner=NULL,version=version+1,
    available_at=now()+$2*interval '1 millisecond',error_code=NULL WHERE id=$1`,[task.id,handoff.delayMs,handoff.state]);
   await tx.query("UPDATE task_attempts SET state='waiting_external',finished_at=now() WHERE task_id=$1 AND attempt_no=$2",[task.id,a.attempt]);
   await enqueueIntent(tx,task.id,handoff.delayMs);
   await event(tx,task.id);
   return true;
  });
  a.stepOutcome=deferred?'deferred':'stale';
  return false;
 }
 async execute(a:Attempt){
  a.stepOutcome=undefined;
  if(a.signal?.aborted){a.stepOutcome='stale';return false;}
  const handler=this.options.resolveTask?.(a.task.kind)?.run;
  if(!handler)return this.fail(a,'TASK_KIND_UNSUPPORTED',false);
  const result=await handler(a,this);
  a.stepOutcome??='stale';
  return typeof result==='boolean'?result:this.finish(a,result.digest,result.bytes,result.apply);
 }
}
