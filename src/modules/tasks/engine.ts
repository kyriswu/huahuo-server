import type { VoiceprintCapabilities } from '../voiceprint/dispatch.js';
import type { ChatJobs } from '../chat/jobs.js';
import { chatKind } from '../chat/model.js';
import type { LinkExtractionJobs } from '../content-assets/link-import.js';
import type { AssetFileExtractionJobs } from '../content-assets/file-extraction.js';
import { failInsightAttempt } from '../content-assets/insight-jobs.js';
import { RecordingOutlineJobs, failRecordingOutlineRun } from '../funasr/recording-outline.js';
import { recordingOutlineKind } from '../funasr/recording-status.js';
import type { TextIngestionJobs } from '../text-ingestion/jobs.js';
import type pg from 'pg';
import type { StorageJobs } from '../storage/jobs.js';
import { randomUUID } from 'node:crypto';
import { transaction } from '../identity/store.js';
import { type TaskRow, hash, event, enqueueIntent, retryDelay,positioningKind,extractOriginalKind,initialOutlineKind,insightKind,linkExtractionKind,linkChildSettledSql,linkOutlineKind,parserRequestId,funAsrTaskKind,isFunAsrTask,videoPreparationKind } from './model.js';
import {ParserExecutionDeferred} from '../../lib/document-parser-machine/index.js';
import type {ProcessingNodeJobs} from '../processing-nodes/jobs.js';
import { UnavailableTagExtractor, extractBoundedTags, validateTagLabels, type TagExtractor } from '../content-assets/tag-extractor.js';
import type { Attempt, ExternalTaskExecutor, TaskExecutor, TaskStepOutcome } from './execution.js';
import type { ContentAssetIndexJobs } from '../ingestion/jobs.js';
import { withApplicationMetrics, type TaskMetrics, type TaskResult } from '../../plugins/metrics.js';
import { finalizeTaskTx, lockOwnedAttemptTx } from './lifecycle.js';
import { finalizeUnsuccessfulTaskTx } from './reservations.js';
import type { BillingService } from '../billing/service.js';
import { allowPositioningRetry, type PositioningJobs } from '../basic-positioning/jobs.js';
import type { VoiceprintJobs } from '../voiceprint/jobs.js';
import { enrollmentKind, voiceprintMatchKind } from '../voiceprint/model.js';
import type { VideoTranscriptionJobs } from './video-transcription-jobs.js';
export type { Attempt, TaskStepOutcome } from './execution.js';
export class TaskEngine {
 constructor(
  readonly pool: pg.Pool,
  readonly leaseMs = 15000,
  readonly billing?: BillingService,
  readonly storage?: StorageJobs,
  readonly tagExtractor: TagExtractor = new UnavailableTagExtractor('disabled'),
  readonly rag?: TaskExecutor,
  readonly contentAssetIndex?: ContentAssetIndexJobs,
  readonly textIngestion?: TextIngestionJobs,
  readonly nodeJobs?: ProcessingNodeJobs,
  readonly metrics?: TaskMetrics,
  readonly asr?: ExternalTaskExecutor,
  readonly recordingOutline: Pick<RecordingOutlineJobs,'execute'> = new RecordingOutlineJobs(pool),
  readonly linkJobs?: LinkExtractionJobs,
  readonly video?: Pick<VideoTranscriptionJobs,'execute'>,
  readonly fileExtraction?: Pick<AssetFileExtractionJobs,'execute'>,
  readonly voiceprints?: Pick<VoiceprintJobs,'execute'>,
  readonly positioning?: Pick<PositioningJobs,'execute'>,
  readonly chat?: Pick<ChatJobs,'execute'>,
 ){}
 private transaction<T>(operation:(tx:pg.PoolClient)=>Promise<T>){return withApplicationMetrics(this.metrics,()=>transaction(this.pool,operation));}
 private recordAttempt(kind:string,result:TaskResult){try{this.metrics?.recordTaskAttempt(kind,result);}catch{/* Diagnostics cannot replace a committed attempt result. */}}
 async claim(id:string,owner:string,skipVoiceprint=false):Promise<Attempt|null>{return this.transaction(async tx=>{
  const r=await tx.query<TaskRow>(`SELECT t.* FROM tasks t WHERE id=$1 AND available_at<=now()
   AND queue<>'voiceprint' AND (NOT $4::boolean OR kind<>$5)
   AND (kind<>$2 OR ($3::boolean AND external_reference='funasr:'||id::text)) AND (
   (state IN ('queued','retry_scheduled') AND external_state='none') OR
   (state IN ('waiting_external','reconciling','cancel_requested') AND (lease_until IS NULL OR lease_until<now()) AND (
    (kind IN ('rag.document-ingest','text.ingest','content-asset.extract-original','chat.reply') AND (external_reference LIKE 'xberg-bound:%' OR external_reference LIKE 'xberg-job:%' OR external_reference LIKE 'xberg-cancelling:%')) OR
    (kind='processing.node-start' AND external_reference LIKE 'node-start:%') OR
    (${linkChildSettledSql}) OR
    kind=$2))
  ) FOR UPDATE`,[id,funAsrTaskKind,Boolean(this.asr),skipVoiceprint,enrollmentKind]);
  return r.rows[0] ? this.claimLocked(tx,r.rows[0],owner) : null;
 });}
 async claimVoiceprint(owner: string, weight: number, ceiling: number, capabilities: VoiceprintCapabilities): Promise<Attempt | null> {
  return this.transaction(async tx => {
   const { rows: [cursor] } = await tx.query<{ enrollments_since_match: number; capacity: number; paused: boolean }>(
    `SELECT enrollments_since_match,least(inflight_limit,$1) AS capacity,resume_after>now() AS paused
     FROM voiceprint_dispatch WHERE id=true FOR UPDATE`, [ceiling]);
   if (!cursor) throw new Error('VOICEPRINT_DISPATCH_CURSOR_MISSING');
   if (cursor.paused) return null;
   const running = await tx.query<{ count: number }>(`SELECT count(*)::int AS count FROM tasks
     WHERE state='running' AND kind IN ('voiceprint.enroll','voiceprint.match-transcript') AND lease_until>now()`);
   if (running.rows[0]!.count >= cursor.capacity) return null;
   const streak = cursor.enrollments_since_match;
   const kinds = streak >= weight ? [voiceprintMatchKind,enrollmentKind] : [enrollmentKind,voiceprintMatchKind];
   for (const kind of kinds) {
    if (kind === voiceprintMatchKind ? !capabilities.match : !capabilities.enroll) continue;
    const { rows: [task] } = await tx.query<TaskRow>(`
     SELECT * FROM tasks WHERE kind=$1 AND kind IN ('voiceprint.enroll','voiceprint.match-transcript')
       AND (state IN ('queued','retry_scheduled') OR (kind='voiceprint.match-transcript' AND state='waiting_external'))
       AND external_state='none' AND available_at<=now()
     ORDER BY available_at,created_at,id LIMIT 1 FOR UPDATE SKIP LOCKED`,[kind]);
    if (!task) continue;
    const attempt = await this.claimLocked(tx,task,owner);
    if (attempt) {
     await tx.query('UPDATE voiceprint_dispatch SET enrollments_since_match=$1 WHERE id=true',
      [kind===enrollmentKind ? Math.min(streak+1,weight) : 0]);
     attempt.voiceprintAtCapacity = running.rows[0]!.count + 1 === cursor.capacity;
     attempt.voiceprintCeiling = ceiling;
    }
    return attempt;
   }
   return null;
  });
 }
 private async claimLocked(tx:pg.PoolClient,t:TaskRow,owner:string):Promise<Attempt|null>{
  const id=t.id;
  const continuation=Boolean(parserRequestId(t.external_reference))||
   t.kind===linkExtractionKind&&t.state==='waiting_external'||
   t.kind==='processing.node-start'&&t.attempt_no>0||
   isFunAsrTask(t)&&t.attempt_no>0&&['waiting_external','reconciling','cancel_requested'].includes(t.state);
  if(!continuation&&t.attempt_no-t.resume_count>=t.max_attempts){await finalizeUnsuccessfulTaskTx(tx,t,{state:'failed',errorCode:'ATTEMPTS_EXHAUSTED',retryable:true});return null;}
  const updated=await tx.query<TaskRow>("UPDATE tasks SET state='running',attempt_no=attempt_no+1,resume_count=resume_count+$4,version=version+1,lease_owner=$2,lease_until=clock_timestamp()+$3*interval '1 millisecond' WHERE id=$1 RETURNING *",[id,owner,this.leaseMs,continuation?1:0]);
  const task=updated.rows[0]!;await tx.query("INSERT INTO task_attempts(task_id,attempt_no,version,owner,state) VALUES($1,$2,$3,$4,'running')",[id,task.attempt_no,task.version,owner]);await event(tx,id);
  return {task,owner,version:task.version,attempt:task.attempt_no};
 }
 async yieldVoiceprint(a: Attempt, delayMs: number, apply?: (tx: pg.PoolClient) => Promise<void>, fault?: string) {
  const deferred = await this.transaction(async tx => {
   const task = await lockOwnedAttemptTx(tx,a);
   if (!task) return false;
   if (apply) await apply(tx);
   if (fault === 'VOICEPRINT_SERVICE_BUSY' || fault === 'VOICEPRINT_SERVICE_UNAVAILABLE') {
    await tx.query(`UPDATE voiceprint_dispatch SET inflight_limit=greatest(1,inflight_limit/2),
      resume_after=greatest(resume_after,now()+$1*interval '1 millisecond'),
      probe_after=now()+interval '15 seconds' WHERE id=true`, [Math.min(delayMs, 30_000)]);
   }
   await tx.query(`UPDATE tasks SET state=$3,resume_count=resume_count+1,
     lease_owner=NULL,lease_until=NULL,version=version+1,available_at=now()+$2*interval '1 millisecond',
     error_code=NULL,retryable=false,
     voiceprint_failure_since=CASE WHEN nullif($4::text,'VOICEPRINT_SERVICE_BUSY') IS NULL THEN voiceprint_failure_since ELSE coalesce(voiceprint_failure_since,now()) END,
     voiceprint_failures=voiceprint_failures+CASE WHEN nullif($4::text,'VOICEPRINT_SERVICE_BUSY') IS NULL THEN 0 ELSE 1 END
     WHERE id=$1`,[task.id,delayMs,task.kind===voiceprintMatchKind?'waiting_external':'queued',fault??null]);
   await tx.query("UPDATE task_attempts SET state='waiting_external',error_code=$3,finished_at=now() WHERE task_id=$1 AND attempt_no=$2",
    [task.id,a.attempt,fault??null]);
   await event(tx,task.id);
   return true;
  });
  a.stepOutcome=deferred?'deferred':'stale';
  return false;
 }
 async heartbeat(a:Attempt){const r=await (a.heartbeatClient ?? this.pool).query(`WITH locked AS MATERIALIZED (
  SELECT id,lease_owner,version,attempt_no,state,lease_until FROM tasks WHERE id=$1 FOR UPDATE
 ) UPDATE tasks t SET lease_until=clock_timestamp()+$5*interval '1 millisecond' FROM locked l
 WHERE t.id=l.id AND l.lease_owner=$2 AND l.version=$3 AND l.attempt_no=$4
  AND l.state='running' AND l.lease_until>clock_timestamp()`,[a.task.id,a.owner,a.version,a.attempt,this.leaseMs]);return r.rowCount===1;}
 async finish(a:Attempt,digest:string,byteCount:number,apply?:(tx:pg.PoolClient)=>Promise<void>){const applied=await this.transaction(async tx=>{
  const t=await lockOwnedAttemptTx(tx,a);if(!t)return false;
  if(apply)await apply(tx);
  if(a.voiceprintAtCapacity) await tx.query(`UPDATE voiceprint_dispatch
    SET inflight_limit=least(inflight_limit+1,$1),probe_after=now()+interval '15 seconds'
    WHERE id=true AND probe_after<=now() AND resume_after<=now() AND inflight_limit<$1`,[a.voiceprintCeiling]);
  const resultId=randomUUID();await tx.query('INSERT INTO task_results(id,task_id,attempt_no,digest,byte_count) VALUES($1,$2,$3,$4,$5)',[resultId,t.id,a.attempt,digest,byteCount]);
  await tx.query("UPDATE task_attempts SET state='succeeded',finished_at=now() WHERE task_id=$1 AND attempt_no=$2",[t.id,a.attempt]);
  await finalizeTaskTx(tx,t,{state:'succeeded',resultId},async()=>{
   if(this.billing&&t.reservation_id)await this.billing.commitReservationTx(tx,t.reservation_id);
  });return true;
 });a.stepOutcome=applied?'recorded':'stale';if(applied)this.recordAttempt(a.task.kind,'success');return applied;}
 async fail(a:Attempt,code:string,retryable:boolean){
  if(a.task.kind===funAsrTaskKind&&this.asr?.fail)return this.asr.fail(a,code,retryable);
  const outcome=await this.transaction(async tx=>{
  const t=await lockOwnedAttemptTx(tx,a);if(!t)return {applied:false,result:null,stepOutcome:'stale' as TaskStepOutcome};
  if(t.kind===insightKind){
   await failInsightAttempt(tx,t,code,retryable);
   return {applied:true,result:'failure' as const,stepOutcome:'recorded' as const};
  }
  const retry=retryable&&t.attempt_no-t.resume_count<t.max_attempts&&t.external_state==='none',delay=retryDelay(t.attempt_no-t.resume_count);
  const state=t.external_state!=='none'?'reconciling':retry?'retry_scheduled':'failed';
  await tx.query("UPDATE task_attempts SET state='failed',error_code=$3,finished_at=now() WHERE task_id=$1 AND attempt_no=$2",[t.id,a.attempt,code]);
  const outline=t.kind===initialOutlineKind||t.kind===recordingOutlineKind||t.kind===linkOutlineKind;
  if(outline && (state==='failed'||code==='LINK_OUTLINE_PROVIDER_REJECTED'))await failRecordingOutlineRun(tx,t.id,code);
  if(state==='failed'){
   const manualRetry=t.kind===positioningKind && await allowPositioningRetry(tx,t.id,code);
   await finalizeUnsuccessfulTaskTx(tx,t,{state,errorCode:code,retryable:retryable || manualRetry || (outline && code==='AUTH_SESSION_EXPIRED')});
  }
  else{
   await tx.query("UPDATE tasks SET state=$2,error_code=$3,retryable=$4,lease_until=NULL,lease_owner=NULL,version=version+1,available_at=now()+$5*interval '1 millisecond' WHERE id=$1",[t.id,retry&&t.kind===voiceprintMatchKind?'waiting_external':state,code,retryable,delay]);
   if(retry)await enqueueIntent(tx,t.id,delay);await event(tx,t.id);
  }
  return {applied:true,result:state==='reconciling'?null:'failure' as TaskResult,stepOutcome:(state==='failed'?'recorded':state) as TaskStepOutcome};
 });a.stepOutcome=outcome.stepOutcome;if(outcome.result)this.recordAttempt(a.task.kind,outcome.result);return outcome.applied;}
 // Future provider adapters must record intent BEFORE the external call. Recovery never resubmits it.
 async markExternal(a:Attempt,reference:string|null){return this.transaction(async tx=>{
  if(!await lockOwnedAttemptTx(tx,a))return false;
  await tx.query("UPDATE tasks SET external_state='unknown',external_reference=$2 WHERE id=$1",[a.task.id,reference]);return true;
 });}
 async waitingExternal(a:Attempt,reference:string){return this.transaction(async tx=>{
  if(!await lockOwnedAttemptTx(tx,a))return false;
  await tx.query("UPDATE tasks SET state='waiting_external',external_state='submitted',external_reference=$2,lease_owner=NULL,lease_until=NULL,version=version+1 WHERE id=$1",[a.task.id,reference]);
  await tx.query("UPDATE task_attempts SET state='waiting_external',error_code=$3,finished_at=now() WHERE task_id=$1 AND attempt_no=$2",[a.task.id,a.attempt]);await event(tx,a.task.id);return true;
 });}
 async defer(a:Attempt,delayMs:number){const deferred=await this.transaction(async tx=>{
  const row=(await tx.query<TaskRow&{external_reference:string;cancel_requested_at:Date|null}>(`WITH locked AS MATERIALIZED (
   SELECT * FROM tasks WHERE id=$1 FOR UPDATE
  ) SELECT * FROM locked WHERE lease_owner=$2 AND attempt_no=$3 AND lease_until>clock_timestamp()`,[a.task.id,a.owner,a.attempt])).rows[0];
  if(!row)return false;
  const requestId=parserRequestId(row.external_reference);
  // Cancellation fences business writes by advancing version. The same live
  // attempt may still hand off its durable parser receipt after its local step
  // ends; it may neither clear cancellation nor hand off an unknown POST intent.
  const cancelling=row.state==='cancel_requested'&&row.version>a.version&&Boolean(row.cancel_requested_at)&&Boolean(requestId)&&['rag.document-ingest','text.ingest','content-asset.extract-original','chat.reply'].includes(row.kind);
  if(!cancelling&&(row.state!=='running'||row.version!==a.version))return false;
  const ready=requestId&&(await tx.query('SELECT 1 FROM document_parse_callbacks WHERE request_id=$1 AND terminal_state IS NOT NULL AND NOT consumed',[requestId])).rowCount;
  const delay=cancelling||ready?0:delayMs;
  await tx.query("UPDATE tasks SET state=$3,lease_until=NULL,lease_owner=NULL,version=version+1,available_at=now()+$2*interval '1 millisecond',error_code=NULL WHERE id=$1",[a.task.id,delay,cancelling?'cancel_requested':'waiting_external']);
  await tx.query("UPDATE task_attempts SET state='waiting_external',error_code=$3,finished_at=now() WHERE task_id=$1 AND attempt_no=$2",[a.task.id,a.attempt]);
  await enqueueIntent(tx,a.task.id,delay);await event(tx,a.task.id);return true;
 });a.stepOutcome=deferred?'deferred':'stale';return false;}
 async execute(a:Attempt){
  a.stepOutcome=undefined;
  try{const result=await this.executeOwned(a);a.stepOutcome??='stale';return result;}catch(error){if(error instanceof ParserExecutionDeferred)return this.defer(a,error.delayMs);throw error;}
 }
 private async executeOwned(a:Attempt){
  if(a.task.kind===insightKind){
   // Legacy queued work has no live request scope. The owner can retry via API.
   return this.fail(a,'AUTH_SESSION_EXPIRED',true);
  }
  if(a.task.kind===chatKind){
   if(!this.chat)return this.fail(a,'CHAT_WORKER_UNAVAILABLE',false);
   return this.chat.execute(a,this);
  }
  if(a.task.kind===positioningKind){
   if(!this.positioning)return this.fail(a,'AI_TEMPLATE_EXECUTOR_UNAVAILABLE',false);
   return this.positioning.execute(a,this);
  }
  if(a.task.kind===enrollmentKind || a.task.kind===voiceprintMatchKind){
   if(!this.voiceprints)return this.fail(a,'VOICEPRINT_SERVICE_UNAVAILABLE',false);
   return this.voiceprints.execute(a,this);
  }
  if(a.task.kind===videoPreparationKind){
   if(!this.video)return this.fail(a,'VIDEO_WORKER_NOT_CONFIGURED',false);
   return this.video.execute(a,this);
  }
  if(a.task.kind===linkExtractionKind){
   if (!this.linkJobs) throw new Error('LINK_WORKER_NOT_CONFIGURED');
   return this.linkJobs.execute(a,this);
  }
  if(a.task.kind===funAsrTaskKind){
   if(!this.asr)throw new Error('FUNASR_WORKER_NOT_CONFIGURED');
   return this.asr.execute(a);
  }
  if(a.task.kind===initialOutlineKind||a.task.kind===recordingOutlineKind||a.task.kind===linkOutlineKind){
   const result=await this.recordingOutline.execute(a);
   return this.finish(a,result.digest,result.bytes,result.apply);
  }
  if(a.task.kind===extractOriginalKind){
   if (!this.fileExtraction) return this.fail(a,'FILE_EXTRACTION_NOT_CONFIGURED',false);
   const result=await this.fileExtraction.execute(a);
   return this.finish(a,result.digest,result.bytes,result.apply);
  }
  if(a.task.kind==='processing.node-start'&&this.nodeJobs){const result=await this.nodeJobs.execute(a);return this.finish(a,result.digest,result.bytes);}
  if(a.task.kind==='text.ingest'&&this.textIngestion){const result=await this.textIngestion.execute(a);return this.finish(a,result.digest,result.bytes);}
  if(a.task.kind.startsWith('storage.')&&this.storage){const result=await this.storage.execute(a);return this.finish(a,result.digest,result.bytes);}
  if(a.task.kind==='kb.content-asset-cleanup'&&this.contentAssetIndex){const result=await this.contentAssetIndex.executeCleanup(a);return this.finish(a,result.digest,result.bytes);}
  if(['rag.document-ingest','rag.toc-refresh','rag.document-cleanup'].includes(a.task.kind)&&this.rag){const result=await this.rag.execute(a);return this.finish(a,result.digest,result.bytes);}
  if(a.task.kind==='kb.content-asset-index'&&this.contentAssetIndex){const result=await this.contentAssetIndex.execute(a);return this.finish(a,result.digest,result.bytes);}
  if(a.task.kind==='content-asset.tag-extract'){
   if(!await this.heartbeat(a))return false;
   const input=(await this.pool.query('SELECT body FROM task_inputs WHERE id=$1 AND user_id=$2 AND workspace_id IS NULL',[a.task.input_id,a.task.user_id])).rows[0];
   if(!input)return this.fail(a,'INPUT_UNAVAILABLE',false);
   const spec=JSON.parse(String(input.body)) as {contentAssetId:string;contentAssetRevisionId:string;tagSetVersion:number};
   if(!Number.isSafeInteger(spec.tagSetVersion)||spec.tagSetVersion<0)return this.fail(a,'TAG_INPUT_INVALID',false);
   const asset=(await this.pool.query(`SELECT asset.*,p.content_markdown,j.content_asset_revision_id AS job_revision FROM content_assets asset
     JOIN content_jobs j ON j.content_asset_id=asset.content_asset_id AND j.task_id=$3 AND j.operation='tag_extract'
     LEFT JOIN content_asset_parts p ON p.content_asset_id=asset.content_asset_id AND p.part='raw'
     WHERE asset.content_asset_id=$1 AND asset.user_id=$2`,[spec.contentAssetId,a.task.user_id,a.task.id])).rows[0];
   const outcome=(status:string)=>this.finish(a,hash(status),0,async tx=>{
     await tx.query('UPDATE content_jobs SET outcome=$2,provider=$3 WHERE task_id=$1',[a.task.id,status,this.tagExtractor.provider]);
   });
   if(!asset||asset.state!=='active'||asset.content_asset_revision_id!==asset.job_revision||spec.tagSetVersion!==Number(asset.tag_set_version))return outcome('stale');
   if(!asset.content_markdown?.trim())return outcome('needs-readable-text');
   let extracted:{provider:string;labels:unknown};
   try { extracted=await extractBoundedTags(this.tagExtractor,{contentAssetId:spec.contentAssetId,contentAssetRevisionId:spec.contentAssetRevisionId,title:asset.title,rawText:asset.content_markdown}); }
   catch(error) { const invalid=error instanceof Error && /TAG_(OUTPUT|INPUT)_/.test(error.message);return this.fail(a,invalid?'TAG_OUTPUT_INVALID':'TAG_PROVIDER_UNAVAILABLE',!invalid&&!(this.tagExtractor instanceof UnavailableTagExtractor)); }
   let labels:string[];
   try { labels=validateTagLabels(extracted.labels); } catch { return this.fail(a,'TAG_OUTPUT_INVALID',false); }
   return this.finish(a,hash(JSON.stringify({labels,provider:extracted.provider})),labels.length,async tx=>{
     const locked=(await tx.query(`SELECT asset.* FROM content_assets asset
       WHERE asset.content_asset_id=$1 AND asset.user_id=$2 FOR UPDATE OF asset`,[spec.contentAssetId,a.task.user_id])).rows[0];
     let status='stale';
     // Only an insight-only write carries a pending tag job to the new asset revision.
     const currentJob = locked && (locked.content_asset_revision_id===asset.job_revision ||
       (await tx.query(`SELECT 1 FROM content_jobs WHERE task_id=$1 AND content_asset_id=$2
         AND operation='tag_extract' AND content_asset_revision_id=$3`,
         [a.task.id,spec.contentAssetId,locked.content_asset_revision_id])).rowCount===1);
     if(locked?.state==='active' && currentJob){
       // Only the first automatic extraction may write the effective set.
       const automatic=spec.tagSetVersion===0 && Number(locked.tag_set_version)===0 && !locked.tag_manual_override;
       if(automatic){
         await tx.query(`DELETE FROM content_asset_tags m USING asset_tags t
           WHERE m.content_asset_id=$1 AND m.source='extracted' AND m.tag_id=t.tag_id AND t.user_id=$2`,
           [spec.contentAssetId,locked.user_id]);
         for(const displayName of [...labels].sort((a,b)=>a.toLowerCase().localeCompare(b.toLowerCase()))){
           const normalized=displayName.normalize('NFKC').trim().toLowerCase();
           const tag=(await tx.query(`INSERT INTO asset_tags(tag_id,user_id,normalized_name,display_name,source)
             VALUES($1,$2,$3,$4,'extracted') ON CONFLICT(user_id,normalized_name) DO UPDATE SET display_name=asset_tags.display_name RETURNING tag_id`,
             [randomUUID(),locked.user_id,normalized,displayName])).rows[0];
           await tx.query("INSERT INTO content_asset_tags(content_asset_id,tag_id,source) VALUES($1,$2,'extracted') ON CONFLICT DO NOTHING",[spec.contentAssetId,tag.tag_id]);
         }
         await tx.query('UPDATE content_assets SET tag_set_version=tag_set_version+1 WHERE content_asset_id=$1',[spec.contentAssetId]);
         await tx.query('INSERT INTO account_content_state(user_id) VALUES($1) ON CONFLICT DO NOTHING',[locked.user_id]);
         const cursor=(await tx.query('UPDATE account_content_state SET next_cursor=next_cursor+1,updated_at=now() WHERE user_id=$1 RETURNING next_cursor',[locked.user_id])).rows[0].next_cursor;
         await tx.query(`INSERT INTO content_events(event_id,user_id,cursor,operation_id,object_kind,object_id,change_type) VALUES($1,$2,$3,$4,'content_asset',$5,'updated')`,[randomUUID(),locked.user_id,cursor,randomUUID(),spec.contentAssetId]);
         status='applied';
       }else if(spec.tagSetVersion===Number(locked.tag_set_version)){
         await tx.query(`INSERT INTO content_asset_tag_suggestions(suggestion_id,user_id,content_asset_id,task_id,content_asset_revision_id,expected_tag_set_version,labels,provider)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(task_id) DO NOTHING`,
           [randomUUID(),locked.user_id,spec.contentAssetId,a.task.id,locked.content_asset_revision_id,spec.tagSetVersion,JSON.stringify(labels),extracted.provider]);
         status='suggested';
       }
     }
     await tx.query('UPDATE content_jobs SET outcome=$2,provider=$3 WHERE task_id=$1',[a.task.id,status,extracted.provider]);
   });
  }
  if(a.task.kind==='demo.digest'){
   const r=await this.pool.query('SELECT body FROM task_inputs WHERE id=$1 AND user_id=$2 AND workspace_id=$3',[a.task.input_id,a.task.user_id,a.task.workspace_id]);
   if(!r.rows[0])return this.fail(a,'INPUT_UNAVAILABLE',false);
   const body=String(r.rows[0].body);return this.finish(a,hash(body),Buffer.byteLength(body));
  }
  if(a.task.kind==='maintenance.check'){
   const r=await this.pool.query("SELECT count(*)::int AS n FROM tasks WHERE state='failed'");
   return this.finish(a,hash(JSON.stringify({failedTasks:r.rows[0].n})),0);
  }
  return this.fail(a,'TASK_KIND_UNSUPPORTED',false);
 }
}
