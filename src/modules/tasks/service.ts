import type pg from 'pg';
import type { AppConfig } from '../../config/config.js';
import { randomUUID } from 'node:crypto';
import { transaction, assertScope, audit, DomainError, type Scope } from '../identity/store.js';
import { idempotent } from '../../lib/idempotency.js';
import type { AdminScope } from '../admin/service.js';
import { type TaskRow, hash, event, enqueueIntent, newTaskMaxAttempts, taskDto, terminal, accountAssetTaskKinds, positioningKind, insightKind, initialOutlineKind, linkOutlineKind, isFunAsrTask } from './model.js';
import type { InsightExecutor } from '../content-assets/insight-executor.js';
import { assertInsightRetry, canRetryUnknownInsight, insightOutcomeUnknown } from '../content-assets/insight.js';
import { createPositioningInput } from '../basic-positioning/service.js';
import { renewOutlineSession } from '../funasr/recording-outline.js';
import { wakeExternalTaskTx } from './external-continuation.js';
import type { BillingService } from '../billing/service.js';
import { hasBoundParserWork, sharedDocumentReceipt, usesParserCallbacks } from '../ingestion/parser-task-continuation.js';
import { encodeDocumentReference } from '../ingestion/document-reference.js';
import { finalizeBusinessFailureTx } from './business-finalization.js';
import { canRecoverStorageDelete } from '../storage/jobs.js';
import {resolveTraceId} from '../../lib/trace.js';
function supportsRuntimeRetry(t: TaskRow) {
 if(t.kind===positioningKind)return t.error_code!=='POSITIONING_OUTCOME_UNKNOWN';
 return t.kind === 'demo.digest' || t.kind === insightKind ||
   ((t.kind === linkOutlineKind || t.kind === initialOutlineKind) && !t.error_code?.endsWith('_OUTCOME_UNKNOWN'));
}

function hasUnknownInsightOutcome(task: TaskRow) {
 return task.kind === insightKind && task.error_code === insightOutcomeUnknown;
}

async function runtimeRetryEligibility(tx:pg.PoolClient,task:TaskRow):Promise<{positioningAnalysisId?:string}|undefined> {
 if (task.state !== 'failed' || task.external_state !== 'none' || !supportsRuntimeRetry(task)) return;
 // Historical unknown insights were stored with retryable=false.
 if (!(hasUnknownInsightOutcome(task) ? await canRetryUnknownInsight(tx, task) : task.retryable)) return;
 if(task.kind!==positioningKind)return {};
 const {rows:[analysis]}=await tx.query<{id:string}>(`SELECT id FROM basic_positioning_analyses
      WHERE user_id=$1 AND task_id=$2 AND completed_at IS NULL AND provider_started_at IS NULL`,[task.user_id,task.id]);
 return analysis?{positioningAnalysisId:analysis.id}:undefined;
}

export async function canRetryRuntime(tx: pg.PoolClient, task: TaskRow) {
 return Boolean(await runtimeRetryEligibility(tx,task));
}
export class TaskService {
 constructor(readonly pool:pg.Pool, private readonly secret:string, readonly billing?:BillingService, private readonly insight?:InsightExecutor,private readonly config?:AppConfig){if(!secret||secret.length<32)throw new Error('IDEMPOTENCY_SECRET_REQUIRED');}
 async authorized(tx:pg.PoolClient,scope:Scope,id:string,locking=false) {
  await assertScope(tx,scope);
  const r=await tx.query<TaskRow>(`SELECT t.* FROM tasks t LEFT JOIN workspaces w ON w.id=t.workspace_id AND w.user_id=t.user_id WHERE t.id=$1 AND t.user_id=$2 AND ((t.workspace_id IS NULL AND t.kind=ANY($3::text[])) OR w.state='ready') ${locking?'FOR UPDATE OF t':''}`,[id,scope.userId,accountAssetTaskKinds]);
  if(!r.rows[0])throw new DomainError(404,'TASK_NOT_FOUND');return r.rows[0];
 }
 async create(scope:Scope,input:{workspaceId:string;text:string},key:string) {
  return transaction(this.pool,async tx=>{
   await assertScope(tx,scope);
   const w=await tx.query("SELECT id FROM workspaces WHERE id=$1 AND user_id=$2 AND state='ready' FOR SHARE",[input.workspaceId,scope.userId]);if(!w.rowCount)throw new DomainError(404,'WORKSPACE_NOT_FOUND');
   return idempotent(tx,this.secret,`${scope.userId}:${input.workspaceId}`,'demo.create',key,input,async()=>{
    const id=randomUUID(),ref=randomUUID();
    await tx.query('INSERT INTO task_inputs(id,user_id,workspace_id,body) VALUES($1,$2,$3,$4)',[ref,scope.userId,input.workspaceId,input.text]);
    const r=await tx.query<TaskRow>("INSERT INTO tasks(id,user_id,workspace_id,kind,queue,input_id,state,trace_id,max_attempts) VALUES($1,$2,$3,'demo.digest','indexing',$4,'queued',$5,$6) RETURNING *",[id,scope.userId,input.workspaceId,ref,resolveTraceId(scope.traceId),newTaskMaxAttempts()]);
    if (this.billing) { const reservation=await this.billing.reserveCreditsTx(tx,{userId:scope.userId,reservationKey:`task:${id}`,requestedCredits:1n,taskId:id}); await tx.query('UPDATE tasks SET reservation_id=$2 WHERE id=$1',[id,reservation.reservationId]); }
    await enqueueIntent(tx,id);await event(tx,id);await audit(tx,scope,'task.create',id);return {task:taskDto(r.rows[0]!)};
   });
  });
 }
 async detail(scope: Scope, id: string) {
  return transaction(this.pool, async tx => {
   const task = await this.authorized(tx, scope, id);
   const allowed = task.attempt_no < 9 && await canRetryRuntime(tx, task);
   return {
    task: taskDto(hasUnknownInsightOutcome(task) ? { ...task, retryable: allowed } : task),
    retryActions: [{ action: 'runtime', title: '重试', allowed }],
   };
  });
 }
 async running(scope:Scope){return transaction(this.pool,async tx=>{await assertScope(tx,scope);const r=await tx.query<TaskRow>("SELECT t.* FROM tasks t LEFT JOIN workspaces w ON w.id=t.workspace_id AND w.user_id=t.user_id WHERE t.user_id=$1 AND ((t.workspace_id IS NULL AND t.kind=ANY($2::text[])) OR w.state='ready') AND t.state NOT IN ('succeeded','failed','cancelled') ORDER BY t.created_at LIMIT 100",[scope.userId,accountAssetTaskKinds]);return {items:r.rows.map(taskDto)};});}
 async events(scope:Scope,id:string,after:number,limit:number){return transaction(this.pool,async tx=>{await this.authorized(tx,scope,id);const r=await tx.query('SELECT sequence,state,created_at FROM task_events WHERE task_id=$1 AND sequence>$2 ORDER BY sequence LIMIT $3',[id,after,limit+1]);const items=r.rows.slice(0,limit).map(e=>({sequence:e.sequence,state:e.state,createdAt:e.created_at.toISOString()}));return {taskId:id,items,nextSequence:items.at(-1)?.sequence??after,hasMore:r.rows.length>limit};});}
 async result(scope:Scope,id:string){return transaction(this.pool,async tx=>{const t=await this.authorized(tx,scope,id);if(t.state!=='succeeded')throw new DomainError(409,'TASK_RESULT_NOT_READY');
  if(t.kind===insightKind && t.result_id===t.id){
   const {rows:[run]}=await tx.query<{result_text:string}>(`SELECT result_text FROM ai_template_runs
     WHERE id=$1 AND user_id=$2 AND scene_key='content_asset_insight' AND state='succeeded'`,[id,scope.userId]);
   if(!run)throw new DomainError(409,'TASK_RESULT_NOT_READY');
   return {taskId:id,resultId:t.id,digest:hash(run.result_text),byteCount:Buffer.byteLength(run.result_text)};
  }
  const r=await tx.query('SELECT id,digest,byte_count FROM task_results WHERE task_id=$1 AND id=$2',[id,t.result_id]);if(!r.rows[0])throw new DomainError(409,'TASK_RESULT_NOT_READY');return {taskId:id,resultId:r.rows[0].id,digest:r.rows[0].digest,byteCount:r.rows[0].byte_count};});}
 async mutate(scope:Scope,id:string,action:'cancel'|'retry',key:string,input:unknown){return transaction(this.pool,async tx=>{
  // Serialize idempotency before the task lock, consistently across all mutations.
  await assertScope(tx,scope);
  return idempotent(tx,this.secret,scope.userId,`task.${action}:${id}`,key,input,async()=>{
   const t=await this.authorized(tx,scope,id,true);await this.change(tx,t,action,scope);await audit(tx,scope,`task.${action}`,id);
   const r=await tx.query<TaskRow>('SELECT * FROM tasks WHERE id=$1',[id]);return {task:taskDto(r.rows[0]!)};
  });
 });}
 async change(tx:pg.PoolClient,t:TaskRow,action:'cancel'|'retry',scope?:Scope) {
  if(action==='retry'){
   if (t.kind === insightKind && t.state === 'succeeded') return;
   if(t.kind===positioningKind&&!scope)throw new DomainError(409,'TASK_RETRY_NOT_ALLOWED');
   const shared = !scope&&t.state==='failed'&&t.retryable&&!t.reservation_id ? sharedDocumentReceipt(t) : undefined;
   const storageRecovery=!scope&&t.kind==='storage.delete';
   const runtime=!shared&&!storageRecovery?await runtimeRetryEligibility(tx,t):undefined;
   const eligible = shared || (storageRecovery ? await canRecoverStorageDelete(tx,t) : runtime);
   if (!eligible) throw new DomainError(409, 'TASK_RETRY_NOT_ALLOWED');
   if((shared?t.attempt_no-t.resume_count:t.attempt_no)>=9)throw new DomainError(409,'TASK_ATTEMPT_LIMIT');
   if((t.kind===linkOutlineKind || t.kind===initialOutlineKind) && scope)await renewOutlineSession(tx,t.id,scope);
   if(t.kind===positioningKind){
    if(!scope||!runtime?.positioningAnalysisId)throw new DomainError(409,'TASK_RETRY_NOT_ALLOWED');
    const inputId=await createPositioningInput(tx,scope,runtime.positioningAnalysisId);
    await tx.query('UPDATE tasks SET input_id=$2 WHERE id=$1',[t.id,inputId]);
   }
   if(t.kind===insightKind)await assertInsightRetry(tx,t,this.config);
   // A terminal failure releases the old reservation. A new execution must
   // reserve the same amount again, within this task mutation's transaction.
   if(t.reservation_id){
    if(!this.billing)throw new DomainError(503,'BILLING_NOT_CONFIGURED');
    if(!t.user_id)throw new DomainError(409,'TASK_RESERVATION_MISMATCH');
    const renewed=await this.billing.reserveTaskRetryTx(tx,{userId:t.user_id,taskId:t.id,reservationId:t.reservation_id,reservationKey:`task:${t.id}:retry:${t.version}`});
    await tx.query('UPDATE tasks SET reservation_id=$2 WHERE id=$1',[t.id,renewed.reservationId]);
   }
   if(shared){
    // Spend one of the original task's ordinary retry attempts while keeping
    // the known parser result and any outstanding cancellation intact.
    await tx.query(`UPDATE tasks SET state='retry_scheduled',version=version+1,
      max_attempts=LEAST(attempt_no-resume_count+3,9),external_reference=$2,error_code=NULL,retryable=false,available_at=now()
      WHERE id=$1`,[t.id,encodeDocumentReference({...shared,receiptAttempt:t.attempt_no+1})]);
   }else{
    await tx.query("UPDATE tasks SET state='queued',version=version+1,max_attempts=LEAST(attempt_no+3,9),error_code=NULL,retryable=false,cancel_requested_at=NULL,available_at=now() WHERE id=$1 AND attempt_no<9",[t.id]);
   }
   // A bounded lifetime attempt budget prevents unlimited automated/admin retries.
   if(t.kind===insightKind){
    if(!scope||!this.insight)throw new DomainError(409,'TASK_RETRY_NOT_ALLOWED');
    await event(tx,t.id);
    await this.insight.claim(tx,scope,t.id);
    return;
   }
   await enqueueIntent(tx,t.id);
  } else {
   if(terminal(t.state)||t.state==='cancel_requested'||t.cancel_requested_at)return;
   if(t.kind==='storage.delete')throw new DomainError(409,'TASK_CANCEL_NOT_ALLOWED');
   // An accepted request cannot be recalled. Preserve its ID even while an explicit retry is queued.
   if(t.kind===insightKind&&(await tx.query(`SELECT 1 FROM ai_template_runs WHERE id=$1
     AND scene_key='content_asset_insight' AND (state='running' OR error_code=$2)`,[t.id,insightOutcomeUnknown])).rowCount)
     throw new DomainError(409,'TASK_EXTERNAL_OUTCOME_UNKNOWN');
   const managedWaiting=usesParserCallbacks(t.kind)&&
    (t.state==='waiting_external'||hasBoundParserWork(t.external_reference)||Boolean(sharedDocumentReceipt(t)));
   const managedAsr=isFunAsrTask(t);
   const next=t.external_state!=='none'||t.state==='running'||managedWaiting||managedAsr?'cancel_requested':'cancelled';
   if(next==='cancelled'){await finalizeBusinessFailureTx(tx,t,{state:'cancelled'});return;}
   await tx.query('UPDATE tasks SET state=$2,cancel_requested_at=now(),version=version+1,retryable=false WHERE id=$1',[t.id,next]);
   if(managedWaiting){await tx.query('UPDATE tasks SET available_at=now() WHERE id=$1',[t.id]);await enqueueIntent(tx,t.id);}
   if(managedAsr&&await wakeExternalTaskTx(tx,t))return;
  }
  await event(tx,t.id);
 }
 async adminDetail(scope:AdminScope,id:string){if(!scope.adminId)throw new DomainError(403,'ADMIN_FORBIDDEN');const r=await this.pool.query<TaskRow>('SELECT * FROM tasks WHERE id=$1',[id]);if(!r.rows[0])throw new DomainError(404,'TASK_NOT_FOUND');return {task:taskDto(r.rows[0])};}
 async adminRetry(scope:AdminScope,id:string,key:string,reason:string,trace:string){if(scope.role!=='superadmin')throw new DomainError(403,'ADMIN_FORBIDDEN');return transaction(this.pool,tx=>idempotent(tx,this.secret,scope.adminId,`admin.retry:${id}`,key,{reason},async()=>{
  const r=await tx.query<TaskRow>('SELECT * FROM tasks WHERE id=$1 FOR UPDATE',[id]);if(!r.rows[0])throw new DomainError(404,'TASK_NOT_FOUND');
  if(r.rows[0].kind===insightKind)throw new DomainError(409,'TASK_RETRY_NOT_ALLOWED');
  await this.change(tx,r.rows[0],'retry');
  await tx.query('INSERT INTO admin_audit_events(id,admin_id,action,target_id,reason,trace_id) VALUES($1,$2,$3,$4,$5,$6)',[randomUUID(),scope.adminId,'task.retry',id,reason,trace]);
  return {task:taskDto((await tx.query<TaskRow>('SELECT * FROM tasks WHERE id=$1',[id])).rows[0]!)};
 }));}
}
