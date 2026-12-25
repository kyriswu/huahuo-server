import type pg from 'pg';
import { randomUUID } from 'node:crypto';
import { DomainError, transaction } from '../identity/store.js';
import { queues, type TaskRow, type QueueName, enqueueIntent,event,retryDelay } from './model.js';
import { continuationTaskSql, releasedLeaseSql, runnableTaskSql, type ExpiredTask, type SchedulerDeliveryPolicy } from './delivery-policy.js';
import { finalizeUnsuccessfulTaskTx } from './reservations.js';
import { abandonRunningAttemptSql } from './lifecycle.js';
import { observeTaskMetrics, withApplicationMetrics, type TaskDispatchResult, type TaskMetrics } from '../../plugins/metrics.js';
import { DISPATCH_BATCH_SIZE, MAX_EXTRA_DELIVERIES, EXTRA_DISPATCH_BUDGET_MS, worldAsrQueue } from './task-policy.js';
export interface Delivery {id:string;task_id:string;queue:QueueName|'voiceprint';attempts:number;background?:boolean;}
type DeliveryLane = Delivery['queue'] | typeof worldAsrQueue;
type ClaimedDelivery = Delivery & { wait_seconds: number };
export interface TaskPublisher {publish(delivery:Delivery):Promise<void>;}
export interface RecoveryFailure {taskId:string;code:string;}
interface QueueBacklog<Queue extends string = QueueName> {queue:Queue;pendingCount:number;oldestWaitingSeconds:number;}
interface Backlog {count:number;dueCount:number;oldestDueSeconds:number;queues:QueueBacklog[];}
const RECOVERY_PAGE_SIZE = 50;

export class TaskScheduler {
 private repairAfter?:{id:string;created:string};
 private recoveryAfter?:{id:string;updated_at:string};
 private backlogSnapshot?:{at:number;value:Backlog};
 constructor(readonly pool:pg.Pool,readonly publisher:TaskPublisher,readonly owner:string=randomUUID(),readonly redeliveryMs=30000,private readonly metrics?:TaskMetrics,private readonly delivery?:SchedulerDeliveryPolicy){}
 private transaction<T>(operation:(tx:pg.PoolClient)=>Promise<T>){return withApplicationMetrics(this.metrics,()=>transaction(this.pool,operation));}
 async recover(){
  // Walk stable keyset pages so even a full page of broken reservations cannot
  // starve later tasks. This cursor is only a scan optimization; PG owns state.
  const candidates=()=>this.pool.query<{id:string;updated_at:string}>(`SELECT id,updated_at::text AS updated_at FROM tasks t
   WHERE state IN ('running','cancel_requested') AND ${releasedLeaseSql}
    AND ($1::timestamptz IS NULL OR (updated_at,id)>($1,$2::uuid))
    AND (${this.delivery?.recoverable??'true'})
   ORDER BY updated_at,id LIMIT ${RECOVERY_PAGE_SIZE}`,[this.recoveryAfter?.updated_at??null,this.recoveryAfter?.id??null]);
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
  const {rows:[task]}=await tx.query<TaskRow>(`SELECT * FROM tasks t WHERE id=$1 AND state IN ('running','cancel_requested')
   AND (lease_until<clock_timestamp() OR lease_until IS NULL)
   AND (${this.delivery?.recoverable??'true'}) FOR UPDATE SKIP LOCKED`,[id]);
  if(!task)return false;
  // The task row was acquired with SKIP LOCKED. Recovery can also lock its attempt and billing rows.
  await tx.query("SET LOCAL lock_timeout = '50ms'");
  const special=this.delivery?.recover ? await this.delivery.recover(tx,task) : undefined;
  if(special==='handled')return true;
  const recovery:ExpiredTask=special??{state:task.external_state!=='none'?'reconciling':
   task.state==='cancel_requested'?'cancelled':task.attempt_no-task.resume_count>=task.max_attempts?'failed':'queued'};
  const {state,restoreBudget,redispatch}=recovery;
  await tx.query(abandonRunningAttemptSql,[task.id,task.attempt_no]);
  if(state==='failed')await (this.delivery?.finalizeFailure??finalizeUnsuccessfulTaskTx)(tx,task,{state,errorCode:'ATTEMPTS_EXHAUSTED',retryable:true});
  else if(state==='cancelled')await (this.delivery?.finalizeFailure??finalizeUnsuccessfulTaskTx)(tx,task,{state});
  else{
   await tx.query(`UPDATE tasks SET state=$2,version=version+1,lease_owner=NULL,lease_until=NULL,available_at=now(),
    error_code=NULL,retryable=false,resume_count=resume_count+$3 WHERE id=$1`,[task.id,state,Number(restoreBudget??false)]);
   if(state==='queued'||redispatch)await enqueueIntent(tx,task.id);
   await event(tx,task.id);
  }
  return true;
 });}
 private async repairDeliveries(){
  const after=this.repairAfter;
  this.repairAfter=await this.transaction(async tx=>{
   // Advance over a full page even if those same jobs become due again before the next scan.
   // Keep outbox history lookup correlated to each due task, using task_id rather than a history-wide anti-join.
   const scan=(cursor:typeof after)=>tx.query<{id:string;created:string}>(`SELECT t.id,t.created_at::text AS created
    FROM tasks t WHERE t.queue=ANY($2::text[]) AND t.available_at<=now()
    AND ($3::timestamptz IS NULL OR (t.created_at,t.id)>($3,$4::uuid))
    AND ((${runnableTaskSql}) OR ${continuationTaskSql(this.delivery?.continuations)})
    AND NOT EXISTS(SELECT 1 FROM task_outbox o WHERE o.task_id=t.id
      AND (o.status IN ('pending','delivering') OR o.sent_at>now()-$1*interval '1 millisecond') OFFSET 0)
    ORDER BY t.created_at,t.id LIMIT ${RECOVERY_PAGE_SIZE} FOR UPDATE SKIP LOCKED`,[this.redeliveryMs,queues,cursor?.created??null,cursor?.id??null]);
   let pending=await scan(after);
   if(!pending.rowCount&&after)pending=await scan(undefined);
   if(!pending.rowCount)return;
   // Recheck after obtaining the task locks with a fresh statement snapshot. Choose
   // the latest sent ID before skipping locks. A busy ID is not missing history.
   const missing=await tx.query<{task_id:string}>(`WITH latest AS MATERIALIZED (
     SELECT c.task_id,prior.id FROM unnest($1::uuid[]) AS c(task_id)
     LEFT JOIN LATERAL (
       SELECT id FROM task_outbox WHERE task_id=c.task_id AND status='sent'
       ORDER BY sent_at DESC NULLS LAST,created_at DESC,id DESC LIMIT 1
     ) prior ON true
     WHERE NOT EXISTS(SELECT 1 FROM task_outbox o WHERE o.task_id=c.task_id
       AND (o.status IN ('pending','delivering') OR o.sent_at>now()-$2*interval '1 millisecond'))
    ), unlocked AS (
     SELECT o.id FROM task_outbox o JOIN latest l ON l.id=o.id
     WHERE o.status='sent' FOR UPDATE OF o SKIP LOCKED
    ), repaired AS (
     UPDATE task_outbox o SET status='pending',available_at=now(),lease_owner=NULL,lease_until=NULL,last_error=NULL
     FROM unlocked u WHERE o.id=u.id
    ) SELECT task_id FROM latest WHERE id IS NULL`,[pending.rows.map(t=>t.id),this.redeliveryMs]);
   await enqueueIntent(tx,missing.rows.map(task=>task.task_id));
   return pending.rowCount===RECOVERY_PAGE_SIZE?pending.rows.at(-1):undefined;
  });
 }
 async claim(priority?: ReadonlySet<Delivery['queue']>,excluded?:ReadonlySet<DeliveryLane>):Promise<ClaimedDelivery|null>{
  const args:unknown[]=[];
  const prefer=priority?.size ? `(t.queue=ANY($${args.push([...priority])}::text[])) DESC,` : '';
  const filter=excluded?.size ? `AND (CASE WHEN t.background THEN '${worldAsrQueue}' ELSE t.queue END)<>ALL($${args.push([...excluded])}::text[])` : '';
  // Drive the lookup from due outbox rows. Keep the task PK lookup parameterized
  // to avoid a hash join scanning every historical task for a single claim.
  const r=await this.pool.query<ClaimedDelivery>(`WITH candidate AS MATERIALIZED (
   SELECT o.id,o.task_id,t.queue,o.attempts,t.background,
   (extract(epoch FROM clock_timestamp()) - extract(epoch FROM
     CASE WHEN o.status='pending' THEN o.available_at ELSE o.lease_until END))::double precision AS wait_seconds
   FROM task_outbox o
   JOIN LATERAL (SELECT queue,(user_id IS NULL AND queue='transcription') AS background FROM tasks WHERE id=o.task_id OFFSET 0) t ON true
   WHERE ((o.status='pending' AND o.available_at<=now()) OR (o.status='delivering' AND o.lease_until<now()))
   ${filter} ORDER BY ${prefer} t.background,o.available_at,o.id LIMIT 1 FOR UPDATE OF o SKIP LOCKED
  ) UPDATE task_outbox o SET status='delivering',lease_owner=$${args.push(this.owner)},
    lease_until=clock_timestamp()+interval '10 seconds',attempts=o.attempts+1
  FROM candidate c WHERE o.id=c.id
  RETURNING c.id,c.task_id,c.queue,c.attempts,c.wait_seconds,c.background`,args);
  return r.rows[0]??null;
 }
 async acknowledge(d:Delivery){
  const updated=await this.pool.query(`UPDATE task_outbox SET status='sent',sent_at=now(),lease_until=NULL,lease_owner=NULL,last_error=NULL
   WHERE id=$1 AND lease_owner=$2 AND status='delivering' AND attempts=$3::integer+1`,[d.id,this.owner,d.attempts]);
  return updated.rowCount===1;
 }
 async dispatch(limit = DISPATCH_BATCH_SIZE, canClaim = () => true,
   unseen?: Set<Delivery['queue']>, preferUnseen = false,
   failedQueues = new Set<DeliveryLane>()): Promise<number> {
  let dispatched = 0;
  for(let tries=0;tries<limit && canClaim();tries++){
   const delivery = await this.claim(preferUnseen ? unseen : undefined,failedQueues);
   if (!delivery) break;
   if (unseen && !unseen.delete(delivery.queue) && preferUnseen) unseen.clear();
   const lane = delivery.background ? worldAsrQueue : delivery.queue;
   let result: TaskDispatchResult = 'publish_failed';
   try {
    if (queues.some(queue=>queue===delivery.queue)) await this.publisher.publish(delivery);
    result = 'confirm_failed';
    // A Worker may already have consumed the wake-up, or a newer delivery may own it.
    result = await this.acknowledge(delivery) ? 'success' : 'confirm_stale';
   } catch {
    await this.pool.query(`UPDATE task_outbox SET status='pending',available_at=now()+$3*interval '1 millisecond',lease_until=NULL,lease_owner=NULL,last_error='QUEUE_UNAVAILABLE'
     WHERE id=$1 AND lease_owner=$2 AND status='delivering' AND attempts=$4::integer+1`,
    [delivery.id, this.owner, retryDelay(delivery.attempts), delivery.attempts]);
    // Try each unavailable queue at most once per tick. Healthy queues retain the remaining batch budget.
    failedQueues.add(lane);
    continue;
   } finally {
    observeTaskMetrics(this.metrics, metrics => {
     metrics.recordTaskDispatch?.(lane, result);
     metrics.recordTaskStage?.(lane, 'outbox', delivery.wait_seconds);
    });
   }
   dispatched++;
  }
  return dispatched;
 }
 async backlog():Promise<Backlog>{
  const cached=this.backlogSnapshot;if(cached&&performance.now()-cached.at<10000)return cached.value;
  // Reuse the same due eligibility as delivery repair, including ready continuations.
  // Future work and attempts still holding a lease are excluded.
  const dedicatedSql=this.delivery?.dedicatedBacklog?.sql??'SELECT NULL::text AS queue,0::int AS "pendingCount",0::double precision AS "oldestWaitingSeconds" WHERE false';
  const r=await this.pool.query<Backlog & { dedicated: QueueBacklog<string>[] }>(`WITH deliveries AS (
   SELECT count(*)::int count,
    count(due_at)::int AS "dueCount",
    coalesce(extract(epoch FROM now()) - extract(epoch FROM min(due_at)),0)::double precision AS "oldestDueSeconds"
   FROM (
    SELECT CASE
     WHEN status='pending' AND available_at<=now() THEN available_at
     WHEN status='delivering' AND lease_until<now() THEN lease_until
    END AS due_at
    FROM task_outbox WHERE status IN ('pending','delivering')
   ) AS open_deliveries
  ), waiting AS (
   SELECT queue,count(*)::int AS "pendingCount",
    greatest(0,extract(epoch FROM now()-min(available_at)))::double precision AS "oldestWaitingSeconds"
   FROM tasks t WHERE t.queue=ANY($1::text[]) AND t.available_at<=now()
    AND ((${runnableTaskSql}) OR (${releasedLeaseSql} AND ${continuationTaskSql(this.delivery?.continuations)}))
   GROUP BY queue
  ), dedicated AS (
   ${dedicatedSql}
  ) SELECT deliveries.*,
    coalesce((SELECT json_agg(waiting) FROM waiting),'[]'::json) AS queues,
    coalesce((SELECT json_agg(dedicated) FROM dedicated),'[]'::json) AS dedicated FROM deliveries`,[queues]);
  const {count,dueCount,oldestDueSeconds,queues: observed,dedicated}=r.rows[0]!;
  const empty = <Queue extends string>(queue:Queue) => ({queue,pendingCount:0,oldestWaitingSeconds:0});
  const value={count,dueCount,oldestDueSeconds,queues:queues.map(queue=>observed.find(item=>item.queue===queue)??empty(queue))};
  this.backlogSnapshot={at:performance.now(),value};
  try {
   this.metrics?.observeTaskOutbox?.(dueCount, oldestDueSeconds);
   for (const kind of this.delivery?.dedicatedBacklog?.kinds??[]) {
    this.metrics?.observeTaskBacklog?.(kind,dedicated.find(item=>item.queue===kind)??empty(kind));
   }
   for(const item of value.queues)this.metrics?.observeTaskBacklog?.(item.queue,item);
  } catch {/* A diagnostic observer cannot invalidate this completed scheduler scan. */}
  return value;
 }
 async tick(isStopping = () => false) {
  return withApplicationMetrics(this.metrics, async () => {
   const recovery = await this.recover();
   const unseen = new Set<Delivery['queue']>(queues);
   const failedQueues = new Set<DeliveryLane>();
   const dispatched = await this.dispatch(DISPATCH_BATCH_SIZE, () => !isStopping(), unseen, false, failedQueues);
   if (dispatched + failedQueues.size === DISPATCH_BATCH_SIZE) {
    // Budget the next claim so an in-flight delivery can still be acknowledged.
    const deadline = performance.now() + EXTRA_DISPATCH_BUDGET_MS;
    // Give each other due queue one delivery inside the existing extra budget.
    // Once all have had a turn, resume oldest-first without a priority sort.
    await this.dispatch(MAX_EXTRA_DELIVERIES, () => !isStopping() && performance.now() < deadline, unseen, true, failedQueues);
   }
   return { ...await this.backlog(), recoveryFailures: recovery.failures };
  });
 }
}
