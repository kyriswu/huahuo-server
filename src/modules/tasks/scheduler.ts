import type pg from 'pg';
import {resolveTraceId} from '../../lib/trace.js';
import { randomUUID } from 'node:crypto';
import { DomainError, transaction } from '../identity/store.js';
import { queues, type TaskRow, type QueueName, enqueueIntent,event,retryDelay,newTaskMaxAttempts,funAsrTaskKind,isFunAsrTask,insightKind,linkChildSettledSql } from './model.js';
import { failInsightAttempt } from '../content-assets/insight-jobs.js';
import { finalizeUnsuccessfulTaskTx } from './reservations.js';
import { observeTaskMetrics, withApplicationMetrics, type TaskDispatchResult, type TaskMetrics } from '../../plugins/metrics.js';
export interface Delivery {id:string;task_id:string;queue:QueueName|'voiceprint';attempts:number;}
type ClaimedDelivery = Delivery & { wait_seconds: number };
export interface TaskPublisher {publish(delivery:Delivery):Promise<void>;wakeChatCleanup?():Promise<void>;}
export interface RecoveryFailure {taskId:string;code:string;}
interface QueueBacklog<Queue extends string = QueueName> {queue:Queue;pendingCount:number;oldestWaitingSeconds:number;}
interface Backlog {count:number;age:number;queues:QueueBacklog[];}
const DISPATCH_BATCH_SIZE = 20;
const MAX_EXTRA_DELIVERIES = 3 * DISPATCH_BATCH_SIZE;
const EXTRA_DISPATCH_BUDGET_MS = 1000;

export class TaskScheduler {
 private recoveryAfter?:{id:string;updated_at:string};
 private backlogSnapshot?:{at:number;value:Backlog};
 constructor(readonly pool:pg.Pool,readonly publisher:TaskPublisher,readonly owner:string=randomUUID(),readonly redeliveryMs=30000,private readonly metrics?:TaskMetrics){}
 private transaction<T>(operation:(tx:pg.PoolClient)=>Promise<T>){return withApplicationMetrics(this.metrics,()=>transaction(this.pool,operation));}
 async recover(){
  // Walk stable keyset pages so even a full page of broken reservations cannot
  // starve later tasks. This cursor is only a scan optimization; PG owns state.
  const candidates=()=>this.pool.query<{id:string;updated_at:string}>(`SELECT id,updated_at::text AS updated_at FROM tasks
   WHERE state IN ('running','cancel_requested') AND (lease_until<now() OR lease_until IS NULL)
    AND ($1::timestamptz IS NULL OR (updated_at,id)>($1,$2::uuid))
    AND (state='running' OR kind<>$3 OR lease_owner IS NOT NULL)
   ORDER BY updated_at,id LIMIT 50`,[this.recoveryAfter?.updated_at??null,this.recoveryAfter?.id??null,funAsrTaskKind]);
  let page=await candidates();
  if(!page.rowCount&&this.recoveryAfter){this.recoveryAfter=undefined;page=await candidates();}
  this.recoveryAfter=page.rows.at(-1);
  let recovered=0;const failures:RecoveryFailure[]=[];
  for(const candidate of page.rows){
   try{if(await this.recoverOne(candidate.id))recovered++;}
   catch(error){
    const code = (error as { code?: string })?.code;
    // Each candidate has its own transaction. Keep unexpected database errors visible.
    if(error instanceof DomainError)failures.push({taskId:candidate.id,code:error.code});
    else if(code==='23505')failures.push({taskId:candidate.id,code:'TASK_RECOVERY_CONFLICT'});
    else if(code==='55P03')failures.push({taskId:candidate.id,code:'TASK_RECOVERY_LOCK_TIMEOUT'});
    else throw error;
   }
  }
  await this.repairDeliveries();
  return {recovered,failures};
 }
 private async recoverOne(id:string){return this.transaction(async tx=>{
  const row=(await tx.query<TaskRow>(`SELECT * FROM tasks WHERE id=$1 AND state IN ('running','cancel_requested')
   AND (lease_until<clock_timestamp() OR lease_until IS NULL)
   AND (state='running' OR kind<>$2 OR lease_owner IS NOT NULL) FOR UPDATE SKIP LOCKED`,[id,funAsrTaskKind])).rows[0];
  if(!row)return false;
  // The task row was acquired with SKIP LOCKED. Recovery can also lock its attempt and billing rows.
  await tx.query("SET LOCAL lock_timeout = '50ms'");
  if(row.kind===insightKind&&row.state==='running'){
   await failInsightAttempt(tx,row,'TASK_LEASE_LOST',true,true);
   return true;
  }
  const managed=row.external_reference?.match(/^(xberg-(bound|job|cancelling):|node-start:)/)||isFunAsrTask(row);
  const voiceprint = row.kind==='voiceprint.enroll' || row.kind==='voiceprint.match-transcript';
  const state=managed?'reconciling':row.external_state!=='none'?'reconciling':row.state==='cancel_requested'?'cancelled':!voiceprint&&row.attempt_no-row.resume_count>=row.max_attempts?'failed':'queued';
  await tx.query("UPDATE task_attempts SET state='abandoned',finished_at=now() WHERE task_id=$1 AND attempt_no=$2 AND state='running'",[row.id,row.attempt_no]);
  if(state==='failed')await finalizeUnsuccessfulTaskTx(tx,row,{state,errorCode:'ATTEMPTS_EXHAUSTED',retryable:true});
  else if(state==='cancelled')await finalizeUnsuccessfulTaskTx(tx,row,{state});
  else{
   await tx.query("UPDATE tasks SET state=$2,version=version+1,lease_owner=NULL,lease_until=NULL,available_at=now(),error_code=NULL,retryable=false,resume_count=resume_count+$3 WHERE id=$1",[row.id,state==='queued'&&row.kind==='voiceprint.match-transcript'?'waiting_external':state,Number(voiceprint&&state==='queued')]);
   if(state==='queued'||managed)await enqueueIntent(tx,row.id);await event(tx,row.id);
  }
  return true;
 });}
 private async repairDeliveries(){return this.transaction(async tx=>{
  // Redis is a delivery mechanism; periodic PG repair also covers acknowledged-but-lost jobs.
  const pending=await tx.query<{id:string}>(`SELECT t.id FROM tasks t WHERE t.queue<>'voiceprint' AND t.available_at<=now() AND (
   (t.state IN ('queued','retry_scheduled') AND t.external_state='none') OR
   (t.state IN ('waiting_external','reconciling') AND (
    (t.kind IN ('rag.document-ingest','text.ingest','content-asset.extract-original','chat.reply') AND (t.external_reference LIKE 'xberg-bound:%' OR t.external_reference LIKE 'xberg-job:%' OR t.external_reference LIKE 'xberg-cancelling:%')) OR
    (t.kind='processing.node-start' AND t.external_reference LIKE 'node-start:%') OR
    (${linkChildSettledSql}) OR
    (t.kind=$2 AND t.external_reference='funasr:'||t.id::text))) OR
   (t.state='cancel_requested' AND t.kind=$2 AND t.external_reference='funasr:'||t.id::text
     AND (t.lease_until IS NULL OR t.lease_until<now())))
   AND NOT EXISTS(SELECT 1 FROM task_outbox o WHERE o.task_id=t.id AND (o.status IN ('pending','delivering') OR o.sent_at>now()-$1*interval '1 millisecond'))
   ORDER BY t.created_at LIMIT 50 FOR UPDATE SKIP LOCKED`,[this.redeliveryMs,funAsrTaskKind]);
  for(const t of pending.rows){
   // A concurrent repair can commit after this scan's snapshot but before
   // it locks the unchanged task row. Recheck with a fresh statement snapshot.
   const current=await tx.query(`SELECT 1 FROM task_outbox WHERE task_id=$1
    AND (status IN ('pending','delivering') OR sent_at>now()-$2*interval '1 millisecond') LIMIT 1`,[t.id,this.redeliveryMs]);
   if(current.rowCount)continue;
   // Repair the same delivery instead of adding another PG row and Redis job
   // while its worker is unavailable. Explicit retries/continuations still
   // create their own intents through enqueueIntent. The task lock above and
   // the pending-delivery unique index serialize these two paths.
   const repaired=await tx.query(`UPDATE task_outbox SET status='pending',available_at=now(),lease_owner=NULL,lease_until=NULL,last_error=NULL
    WHERE id=(SELECT id FROM task_outbox WHERE task_id=$1 AND status='sent'
     ORDER BY sent_at DESC NULLS LAST,created_at DESC,id DESC LIMIT 1 FOR UPDATE)
    RETURNING id`,[t.id]);
   if(!repaired.rowCount)await enqueueIntent(tx,t.id);
  }
 });}
 async schedules(){return this.transaction(async tx=>{
  const r=await tx.query<{id:string;window:string}>(`SELECT id,floor(extract(epoch from now())/interval_seconds)::bigint::text AS window FROM task_schedules
   WHERE enabled AND (last_window IS NULL OR last_window<floor(extract(epoch from now())/interval_seconds)) FOR UPDATE SKIP LOCKED`);
  for(const s of r.rows){
   const id=randomUUID();await tx.query("INSERT INTO tasks(id,kind,queue,state,trace_id,max_attempts) VALUES($1,'maintenance.check','maintenance','queued',$2,$3)",[id,resolveTraceId(),newTaskMaxAttempts()]);
   await tx.query('INSERT INTO task_schedule_windows(schedule_id,window_id,task_id) VALUES($1,$2,$3)',[s.id,s.window,id]);
   await enqueueIntent(tx,id);await event(tx,id);await tx.query('UPDATE task_schedules SET last_window=$2 WHERE id=$1',[s.id,s.window]);
  }return r.rowCount;
 });}
 async claim():Promise<ClaimedDelivery|null>{return this.transaction(async tx=>{
  const r=await tx.query<ClaimedDelivery>(`SELECT o.id,o.task_id,t.queue,o.attempts,
   (extract(epoch FROM clock_timestamp()) - extract(epoch FROM
     CASE WHEN o.status='pending' THEN o.available_at ELSE o.lease_until END))::double precision AS wait_seconds
   FROM task_outbox o JOIN tasks t ON t.id=o.task_id
   WHERE ((o.status='pending' AND o.available_at<=now()) OR (o.status='delivering' AND o.lease_until<now()))
   ORDER BY o.available_at,o.id LIMIT 1 FOR UPDATE OF o SKIP LOCKED`);const d=r.rows[0];if(!d)return null;
  await tx.query("UPDATE task_outbox SET status='delivering',lease_owner=$2,lease_until=now()+interval '10 seconds',attempts=attempts+1 WHERE id=$1",[d.id,this.owner]);return d;
 });}
 async acknowledge(d:Delivery){
  const updated=await this.pool.query(`UPDATE task_outbox SET status='sent',sent_at=now(),lease_until=NULL,lease_owner=NULL,last_error=NULL
   WHERE id=$1 AND lease_owner=$2 AND status='delivering' AND attempts=$3::integer+1`,[d.id,this.owner,d.attempts]);
  return updated.rowCount===1;
 }
 async dispatch(limit = DISPATCH_BATCH_SIZE, canClaim = () => true): Promise<number> {
  let dispatched = 0;
  while (dispatched < limit && canClaim()) {
   const delivery = await this.claim();
   if (!delivery) break;
   let result: TaskDispatchResult = 'publish_failed';
   try {
    if (delivery.queue !== 'voiceprint') await this.publisher.publish(delivery);
    result = 'confirm_failed';
    if (await this.acknowledge(delivery)) result = 'success';
   } catch {
    await this.pool.query(`UPDATE task_outbox SET status='pending',available_at=now()+$3*interval '1 millisecond',lease_until=NULL,lease_owner=NULL,last_error='QUEUE_UNAVAILABLE'
     WHERE id=$1 AND lease_owner=$2 AND status='delivering' AND attempts=$4::integer+1`,
    [delivery.id, this.owner, retryDelay(delivery.attempts), delivery.attempts]);
    break;
   } finally {
    observeTaskMetrics(this.metrics, metrics => {
     metrics.recordTaskDispatch?.(delivery.queue, result);
     metrics.recordTaskStage?.(delivery.queue, 'outbox', delivery.wait_seconds);
    });
   }
   dispatched++;
  }
  return dispatched;
 }
 async backlog():Promise<Backlog>{
  const cached=this.backlogSnapshot;if(cached&&Date.now()-cached.at<10000)return cached.value;
  // Reuse the existing scheduler observation query. Only due queued/retry work
  // is execution backlog; active work and external waits are not queue latency.
  const r=await this.pool.query<Backlog & { dueCount: number; oldestDueSeconds: number; voiceprint: QueueBacklog<string>[] }>(`WITH deliveries AS (
   SELECT count(*)::int count,coalesce(extract(epoch FROM now()-min(created_at)),0)::int age,
    count(due_at)::int AS "dueCount",
    coalesce(extract(epoch FROM now()) - extract(epoch FROM min(due_at)),0)::double precision AS "oldestDueSeconds"
   FROM (
    SELECT created_at,CASE
     WHEN status='pending' AND available_at<=now() THEN available_at
     WHEN status='delivering' AND lease_until<now() THEN lease_until
    END AS due_at
    FROM task_outbox WHERE status IN ('pending','delivering')
   ) AS open_deliveries
  ), waiting AS (
   SELECT queue,count(*)::int AS "pendingCount",
    greatest(0,extract(epoch FROM now()-min(available_at)))::double precision AS "oldestWaitingSeconds"
   FROM tasks WHERE state IN ('queued','retry_scheduled') AND available_at<=now() GROUP BY queue
  ), voiceprint AS (
   SELECT kind AS queue,count(*)::int AS "pendingCount",
    greatest(0,extract(epoch FROM now()-min(created_at)))::double precision AS "oldestWaitingSeconds"
   FROM tasks WHERE kind IN ('voiceprint.enroll','voiceprint.match-transcript') AND external_state='none'
    AND (state IN ('queued','retry_scheduled') OR (state='waiting_external' AND kind='voiceprint.match-transcript'))
   GROUP BY kind
  ) SELECT deliveries.*,
    coalesce((SELECT json_agg(waiting) FROM waiting),'[]'::json) AS queues,
    coalesce((SELECT json_agg(voiceprint) FROM voiceprint),'[]'::json) AS voiceprint FROM deliveries`);
  const {count,age,dueCount,oldestDueSeconds,queues: observed,voiceprint}=r.rows[0]!;
  const empty = <Queue extends string>(queue:Queue) => ({queue,pendingCount:0,oldestWaitingSeconds:0});
  const value={count,age,queues:queues.map(queue=>observed.find(item=>item.queue===queue)??empty(queue))};
  this.backlogSnapshot={at:Date.now(),value};
  try {
   this.metrics?.observeTaskOutbox?.(dueCount, oldestDueSeconds);
   for (const kind of ['voiceprint.enroll','voiceprint.match-transcript']) {
    this.metrics?.observeTaskBacklog?.(kind,voiceprint.find(item=>item.queue===kind)??empty(kind));
   }
   for(const item of value.queues)this.metrics?.observeTaskBacklog?.(item.queue,item);
  } catch {/* A diagnostic observer cannot invalidate this completed scheduler scan. */}
  return value;
 }
 async dispatchChatCleanup() {
  if (!this.publisher.wakeChatCleanup) return;
  const due = await this.pool.query(`SELECT 1 FROM chat_conversation_deletions
    WHERE cleanup_after<=now() OR cleaned_at<now()-interval '7 days' LIMIT 1`);
  if (due.rowCount) await this.publisher.wakeChatCleanup();
 }
 async tick(isStopping = () => false) {
  return withApplicationMetrics(this.metrics, async () => {
   const recovery = await this.recover();
   await this.schedules();
   const dispatched = await this.dispatch(DISPATCH_BATCH_SIZE, () => !isStopping());
   if (dispatched === DISPATCH_BATCH_SIZE) {
    // Budget the next claim so an in-flight delivery can still be acknowledged.
    const deadline = performance.now() + EXTRA_DISPATCH_BUDGET_MS;
    await this.dispatch(MAX_EXTRA_DELIVERIES, () => !isStopping() && performance.now() < deadline);
   }
   await this.dispatchChatCleanup();
   return { ...await this.backlog(), recoveryFailures: recovery.failures };
  });
 }
}
