import {DOCUMENT_CANONICAL_MAX_BYTES} from '../../config/document-extraction.js';
import {configuredDocumentAck} from '../../config/processing-nodes.js';
import type pg from 'pg';
import { Readable } from 'node:stream';
import {createHash} from 'node:crypto';
import {gzip} from 'node:zlib';
import {promisify} from 'node:util';
import type { AppConfig } from '../../config/config.js';
import { canonical, digest } from '../../lib/crypto.js';
import { ParserMachineError,ParserExecutionDeferred,type ParserContext } from '../../lib/document-parser-machine/index.js';
import {ProcessingNodes} from '../processing-nodes/service.js';
import {nodeDocumentConfig,type ProcessingNode} from '../processing-nodes/model.js';
import { DocumentExtractionClient, DocumentExtractionError, documentFileFailure, type ExtractionResponse,
  type ExtractionDocument, type NativeDocumentOptions, type DocumentSubmission } from '../../integrations/document-extraction.js';
import { transaction,DomainError } from '../identity/store.js';
import {fileDocumentParseKind,retryDelay,type TaskRow} from '../tasks/model.js';
import {finalizeUnsuccessfulTaskTx} from '../tasks/reservations.js';
import {finalizeBusinessFailureTx} from '../tasks/business-finalization.js';
import {SearchIndexError} from '../../lib/search-index/types.js';
import type { Attempt, TaskEngine } from '../tasks/engine.js';
import type { StoragePort } from '../storage/port.js';
import {DocumentPreparationError,validateSourceUri, type DocumentSource} from '../rag/document-preparation.js';
import {DocumentCallbacks} from './document-callbacks.js';
import {decodeDocumentReference,encodeDocumentReference,identifiedParserIntent,type DocumentParseState as ParseState} from './document-reference.js';
import {ownedObjectKey} from '../storage/object-locator.js';
import {lockOwnedAttemptTx} from '../tasks/lifecycle.js';
import { deferParserAttempt,sharedDocumentReceipt,sharedReceiptRecoveryExhausted } from './parser-task-continuation.js';
import {lightweightFormat, probeDocument} from './lightweight-document.js';
import {stageExternalDocument} from './external-document.js';
import {currentApplicationMetrics, observeTaskMetrics, type DocumentStage} from '../../plugins/metrics.js';
interface DocumentParserSnapshot { sourceResourceId: string; parseRunId: string; }
export interface SavedExtraction {
  response:ExtractionResponse; content:string; contentHash:string; artifactUri:string; canonicalUri:string; manifestUri:string;
  requestId:string; fingerprint:string;
  configHash:string;
  provider:'local'|'xberg';
}
interface NativeOriginal {
  options?: NativeDocumentOptions;
  validate?(): Promise<void>;
  validateContent?(): Promise<void>;
  canSubmit?(tx: pg.PoolClient): Promise<boolean>;
  sizeBytes?: number;
  open(signal?: AbortSignal): Promise<Readable>;
  prepareSave?(content:string,document:ExtractionResponse['results'][number]):Promise<void>;
  save(tx: pg.PoolClient, content: string, document: ExtractionResponse['results'][number]): Promise<void>;
}
type SaveArtifacts = (tx: pg.PoolClient, saved: SavedExtraction) => Promise<void>;
type SubmissionSource = DocumentSource & { sizeBytes?: number; open?: (signal?: AbortSignal) => Promise<Readable>; cleanup?: () => Promise<void> };
const submissionWindowMs = 120_000;
const submissionPollMs = 10_000;
const documentStage = (stage: DocumentStage, seconds: number) =>
  observeTaskMetrics(currentApplicationMetrics(), metrics => metrics.recordDocumentStage?.(stage, seconds));

function observeDocling(document: ExtractionDocument) {
  const additional = (document.metadata as { additional?: { engine?: unknown; metrics?: Record<string, unknown> } } | undefined)?.additional;
  if (additional?.engine !== 'docling-cpu') return;
  const metrics = additional.metrics;
  const pairs = [
    ['job_queue', metrics?.job_queue_seconds],
    ['chunk_queue_max', metrics?.chunk_queue_max_seconds],
    ['parse_wall', metrics?.parse_wall_seconds],
    ['pipeline_total', (metrics?.pipeline_seconds as {pipeline_total?: unknown} | undefined)?.pipeline_total],
    ['image_publish', metrics?.publish_wall_seconds],
  ] as const;
  for (const [stage, seconds] of pairs) if (typeof seconds === 'number') documentStage(stage, seconds);
}
export class ManagedExtractionError extends Error {constructor(readonly code:string,readonly retryable=false,options?:ErrorOptions){super(code,options);}}
function decode(value:string|null|undefined):ParseState|undefined{
  try{return decodeDocumentReference(value??null);}catch(error){throw new ManagedExtractionError('DOCUMENT_EXTRACTION_STATE_INVALID',false,{cause:error});}
}
const admissionTimeout = (reason: 'startup' | 'capacity') => new ManagedExtractionError(
  reason === 'startup' ? 'DOCUMENT_PARSER_STARTUP_TIMEOUT' : 'DOCUMENT_PARSER_QUEUE_TIMEOUT');
function preparationFailure(error: unknown) {
  if(error instanceof ManagedExtractionError||error instanceof DocumentPreparationError)return error;
  if(error instanceof SearchIndexError)return new ManagedExtractionError(error.code,error.retryable,{cause:error});
  if(error instanceof DomainError)return new ManagedExtractionError(error.code,error.statusCode===503,{cause:error});
}
export class ManagedDocumentExtractor {
  private readonly nodes:ProcessingNodes;
  private readonly callbacks:DocumentCallbacks;
  constructor(private readonly pool:pg.Pool,private readonly config:AppConfig,private readonly storage:StoragePort,
    private readonly fetchImpl:typeof fetch=fetch){this.nodes=new ProcessingNodes(pool,config);this.callbacks=new DocumentCallbacks(pool,config);}
  async close(){await this.nodes.close();}
  private async fence(tx:pg.PoolClient,a:Attempt){
    const task=await lockOwnedAttemptTx(tx,a);
    if(!task?.user_id||task.user_id!==a.task.user_id||task.workspace_id!==a.task.workspace_id)
      throw new ManagedExtractionError('DOCUMENT_EXTRACTION_STALE_ATTEMPT');
    return task;
  }
  private async state(a:Attempt){
    const row=(await this.pool.query<{external_reference:string|null}>('SELECT external_reference FROM tasks WHERE id=$1 AND user_id=$2 AND workspace_id IS NOT DISTINCT FROM $3',
      [a.task.id,a.task.user_id,a.task.workspace_id])).rows[0];
    if(!row)throw new ManagedExtractionError('DOCUMENT_EXTRACTION_STALE_ATTEMPT');return decode(row.external_reference);
  }
  async pending(a:Attempt):Promise<boolean>{const state=await this.state(a);return state?.phase==='bound'||state?.phase==='intent'||state?.phase==='job'||state?.phase==='cancelling';}
  private async saveState(tx:pg.PoolClient,a:Pick<Attempt,'task'>,state:ParseState){
    const external=state.phase==='intent'?'unknown':['job','cancelling'].includes(state.phase)&&state.receiptAttempt===undefined?'submitted':'none';
    const reference=state.phase==='bound'?state:{...state,admissionWait:undefined};
    await tx.query(`UPDATE tasks SET external_state=$2,external_reference=$3,
      pending_document_node_id=CASE WHEN $4 THEN pending_document_node_id ELSE NULL END WHERE id=$1`,
      [a.task.id,external,encodeDocumentReference(reference),state.phase==='bound']);
  }
  private async setState(a:Attempt,state:ParseState){await transaction(this.pool,async tx=>{await this.fence(tx,a);await this.saveState(tx,a,state);});}
  private async cancellationRequested(tx:Pick<pg.PoolClient,'query'>,a:Attempt){return Boolean((await tx.query('SELECT cancel_requested_at FROM tasks WHERE id=$1',[a.task.id])).rows[0]?.cancel_requested_at);}
  private async recordJob(a:Attempt,state:ParseState){
    await transaction(this.pool,async tx=>{
      const row=(await tx.query('SELECT external_reference FROM tasks WHERE id=$1 AND user_id=$2 AND workspace_id IS NOT DISTINCT FROM $3 FOR UPDATE',[a.task.id,a.task.user_id,a.task.workspace_id])).rows[0];
      const intent=row?decode(row.external_reference):undefined;
      // A cancel/lease transition may race the accepted POST. Save only the ID of this exact durable intent;
      // this does not grant a stale worker permission to publish results or start another extraction.
      if(!intent||intent.requestId!==state.requestId||intent.fingerprint!==state.fingerprint||!['intent','job'].includes(intent.phase)
        ||(intent.jobId&&intent.jobId!==state.jobId))throw new ManagedExtractionError('DOCUMENT_EXTRACTION_STALE_ATTEMPT');
      await this.saveState(tx,a,{...intent,phase:'job',jobId:state.jobId});
      await this.callbacks.bindJob(tx,state.requestId,state.jobId!);
    });
  }
  private async cancellation(a:Attempt,state:ParseState):Promise<'send'|'wait'|false>{
    return transaction(this.pool,async tx=>{
      const row=(await tx.query('SELECT cancel_requested_at,external_reference FROM tasks WHERE id=$1 AND user_id=$2 AND workspace_id IS NOT DISTINCT FROM $3 FOR UPDATE',[a.task.id,a.task.user_id,a.task.workspace_id])).rows[0];
      if(!row?.cancel_requested_at&&!state.timedOut)return false;
      const current=decode(row.external_reference);if(current?.requestId!==state.requestId)throw new ManagedExtractionError('DOCUMENT_EXTRACTION_STATE_INVALID');
      if(current.phase==='cancelling')return 'wait';
      if(!state.jobId)return 'send';
      await this.saveState(tx,a,{...state,phase:'cancelling'});return 'send';
    });
  }
  private async cancelTask(tx:pg.PoolClient, task:TaskRow, state:ParseState, remoteState?:string){
    await this.saveState(tx,{task}, {...state,phase:'cancelled',...{remoteState}});
    await this.callbacks.consume(tx,state.requestId);
    await tx.query("UPDATE task_attempts SET state='abandoned',finished_at=now() WHERE task_id=$1 AND state='running'",[task.id]);
    const finalize=task.kind===fileDocumentParseKind?finalizeBusinessFailureTx:finalizeUnsuccessfulTaskTx;
    await finalize(tx,{...task,external_state:'none'},{state:'cancelled',errorCode:state.timedOut?'DOCUMENT_EXTRACTION_TIMEOUT':'TASK_CANCELLED'});
  }
  private async settleCancellation(a:Attempt,state:ParseState,remoteState?:string){
    await transaction(this.pool,async tx=>{
      const row=(await tx.query<TaskRow>('SELECT * FROM tasks WHERE id=$1 AND user_id=$2 AND workspace_id IS NOT DISTINCT FROM $3 AND cancel_requested_at IS NOT NULL FOR UPDATE',[a.task.id,a.task.user_id,a.task.workspace_id])).rows[0];
      if(!row||decode(row.external_reference??null)?.requestId!==state.requestId)throw new ManagedExtractionError('DOCUMENT_EXTRACTION_STALE_ATTEMPT');
      await this.releaseAssignment(tx,state);
      await this.cancelTask(tx,row,state,remoteState);
    });
  }
  private async put(key:string,text:string|Uint8Array,mime:string){
    const bytes=Buffer.from(text),hash=createHash('sha256').update(bytes).digest('hex');
    try{const old=await this.storage.stat(key,mime);if(old.sha256!==hash)throw new ManagedExtractionError('DOCUMENT_EXTRACTION_ARTIFACT_CHANGED');return;}
    catch(error){if(error instanceof ManagedExtractionError)throw error;}
    const saved=await this.storage.put(key,Readable.from([bytes]),mime,bytes.byteLength);
    if(saved.sha256!==hash)throw new ManagedExtractionError('DOCUMENT_EXTRACTION_ARTIFACT_CHANGED');
  }
  private async matchesSharedReceipt(tx:pg.PoolClient,task:TaskRow,state:ParseState){
    if(state.local)return state.phase==='complete';
    const receipt=await this.callbacks.receiptStatus(tx,state.requestId);
    return Boolean(receipt?.terminal_state&&receipt.task_id===task.id&&receipt.fingerprint===state.fingerprint
      &&receipt.job_id===state.jobId&&receipt.consumed===(state.phase==='complete')
      &&(state.phase!=='complete'||receipt.terminal_state==='completed'));
  }
  /** A terminal callback is sufficient to release its original parser slot
   * before doing local index work. Keep the immutable receipt for write retries. */
  private async confirmSharedReceipt(a:Attempt,expected:ParseState){
    const state=await transaction(this.pool,async tx=>{
      const task=await this.fence(tx,a),current=decode(task.external_reference);
      if(!current||current.requestId!==expected.requestId||current.fingerprint!==expected.fingerprint
        ||current.phase!==expected.phase||current.jobId!==expected.jobId)
        throw new ManagedExtractionError('DOCUMENT_EXTRACTION_STALE_ATTEMPT');
      if(!await this.matchesSharedReceipt(tx,task,current))throw new ManagedExtractionError('DOCUMENT_EXTRACTION_STATE_INVALID');
      const marked={...current,receiptAttempt:current.receiptAttempt??a.attempt};
      if(a.attempt-marked.receiptAttempt>task.max_attempts)
        throw new ManagedExtractionError('DOCUMENT_COMPLETION_INTERRUPTED');
      if(current.receiptAttempt===undefined||task.external_state!=='none')await this.saveState(tx,a,marked);
      return marked;
    });
    if(!state.local){
      try{await this.nodes.acknowledgeSettled({requestId:state.requestId,fingerprint:state.fingerprint});}
      catch(error){throw new ManagedExtractionError('DOCUMENT_PARSER_SETTLEMENT_PENDING',true,{cause:error});}
    }
    return state;
  }
  async acknowledgeCompleted(a:Attempt){
    a.diagnosticStage='document_acknowledgement';
    const state=await this.state(a);if(state?.phase!=='complete')return;
    if(a.task.kind===fileDocumentParseKind){await this.confirmSharedReceipt(a,state);return;}
    if(state.local)return;
    try{await this.nodes.acknowledgeSettled({requestId:state.requestId,fingerprint:state.fingerprint});}
    catch(error){if(!(error instanceof ParserMachineError&&['DOCUMENT_PARSER_LEASE_LOST','DOCUMENT_PARSER_NOT_UNCERTAIN'].includes(error.code)))throw error;}
  }
  private async releaseAssignment(tx:pg.PoolClient,state:ParseState){
    if(state.local)return;
    try{return await this.nodes.acknowledgeSettled({requestId:state.requestId,fingerprint:state.fingerprint},tx);}
    catch(error){if(!(error instanceof DomainError&&error.code==='PROCESSING_ASSIGNMENT_MISSING'))throw error;}
  }
  private async recordParseFailure(tx: pg.PoolClient, task: TaskRow, state: ParseState, code: string, retryable = false) {
    await this.releaseAssignment(tx,state);
    await this.saveState(tx,{task},{...state,phase:'failed',stopError:undefined,terminalError:retryable?undefined:code});
    await this.callbacks.consume(tx,state.requestId);
  }
  private async finishBusinessStop(tx: pg.PoolClient, task: TaskRow, state: ParseState, code: string, retryable = false) {
    if (task.cancel_requested_at) {
      await this.releaseAssignment(tx,state);
      await this.cancelTask(tx,task,{...state,stopError:undefined});
      return;
    }
    await this.recordParseFailure(tx,task,state,code,retryable);
    await tx.query("UPDATE task_attempts SET state='failed',finished_at=now(),error_code=$3 WHERE task_id=$1 AND attempt_no=$2",
      [task.id,task.attempt_no,code]);
    const finalize=task.kind===fileDocumentParseKind?finalizeBusinessFailureTx:finalizeUnsuccessfulTaskTx;
    await finalize(tx,{...task,external_state:'none'},{state:'failed',errorCode:code,retryable});
  }
  private async observeStoppedJob(a: Attempt, requestId: string, jobId: string, sendCancel: boolean) {
    try {
      const node = await this.nodes.assigned(requestId);
      const runtime = await this.nodes.runtime(node);
      const client = new DocumentExtractionClient(nodeDocumentConfig(node),this.fetchImpl);
      const timeout = AbortSignal.timeout(10_000);
      const context = await runtime.machine.context(a.signal ? AbortSignal.any([a.signal,timeout]) : timeout);
      if (sendCancel) {
        try { await client.cancel(jobId,context); }
        catch (error) { if (!(error instanceof DocumentExtractionError && error.statusCode === 409)) throw error; }
      }
      const job = await client.jobStatus(jobId,context);
      if (!['completed','failed','cancelled'].includes(String(job.state))) return false;
      await client.ack(jobId,context).catch(() => undefined);
      return true;
    } catch {
      // A lost cancel/status response leaves the existing callback and deadline responsible for settlement.
      return false;
    }
  }
  private async observeSubmission(a:Attempt,state:ParseState & DocumentSubmission) {
    try{
      const node=await this.nodes.assigned(state.requestId);
      const runtime=await this.nodes.runtime(node);
      const timeout=AbortSignal.timeout(5000);
      const context=await runtime.machine.context(a.signal?AbortSignal.any([a.signal,timeout]):timeout);
      return await new DocumentExtractionClient(nodeDocumentConfig(node),this.fetchImpl).submissionStatus(state,context);
    }catch{
      // A network failure or an unrecognized response cannot prove non-admission.
      return 'pending' as const;
    }
  }
  private async confirmExpiredSubmission(tx:pg.PoolClient,task:TaskRow,expected:ParseState & DocumentSubmission){
    const current=decode(task.external_reference);
    if(!identifiedParserIntent(current)||current.requestId!==expected.requestId||current.fingerprint!==expected.fingerprint
      ||current.jobId!==expected.jobId||current.submitBy!==expected.submitBy)
      throw new ParserExecutionDeferred('external',0);
    const receipt=await this.callbacks.receiptStatus(tx,current.requestId);
    if(!receipt||receipt.task_id!==task.id||receipt.fingerprint!==current.fingerprint||receipt.job_id!==current.jobId||receipt.consumed)
      throw new ManagedExtractionError('DOCUMENT_EXTRACTION_STATE_INVALID');
    if(receipt.terminal_state)throw new ParserExecutionDeferred('external',0);
    return current;
  }
  private async recoverSubmission(a:Attempt,state:ParseState & DocumentSubmission):Promise<never>{
    const status=await this.observeSubmission(a,state);
    if(status==='accepted'){
      await this.recordJob(a,state);
      throw new ParserExecutionDeferred('external',0);
    }
    if(status!=='expired')throw new ParserExecutionDeferred('external',submissionPollMs);
    const cancelled=await transaction(this.pool,async tx=>{
      const task=await this.fence(tx,a);
      const current=await this.confirmExpiredSubmission(tx,task,state);
      if(task.cancel_requested_at){
        await this.releaseAssignment(tx,current);
        await this.cancelTask(tx,task,current);
        return true;
      }
      await this.recordParseFailure(tx,task,current,'DOCUMENT_EXTRACTION_SUBMISSION_TIMEOUT',true);
      return false;
    });
    throw new ManagedExtractionError(cancelled?'DOCUMENT_EXTRACTION_CANCELLED':'DOCUMENT_EXTRACTION_SUBMISSION_TIMEOUT',!cancelled);
  }
  private async stopSharedReceipt(a:Attempt,engine:TaskEngine,failure:{code:string;retryable:boolean}){
    const stop=await engine.runTransaction(async tx=>{
      const task=await lockOwnedAttemptTx(tx,a);
      if(!task)return {action:'stale'} as const;
      const receipt=sharedDocumentReceipt(task);
      if(!receipt)return;
      const state={...receipt,receiptAttempt:receipt.receiptAttempt??a.attempt};
      const verified=await this.matchesSharedReceipt(tx,task,state);
      const settled=verified&&(state.local||Boolean((await tx.query('SELECT 1 FROM processing_node_assignments WHERE request_id=$1 AND settled',[state.requestId])).rowCount));
      const pending=verified&&!settled;
      const interrupted=failure.code==='DOCUMENT_COMPLETION_INTERRUPTED';
      const code=!verified?'DOCUMENT_EXTRACTION_STATE_INVALID':pending?'DOCUMENT_PARSER_SETTLEMENT_PENDING':failure.code;
      const retryable=verified&&(pending||interrupted||failure.retryable);
      const exhausted=sharedReceiptRecoveryExhausted(task,state);
      if(receipt.receiptAttempt===undefined&&verified)await this.saveState(tx,a,state);
      if(retryable&&!exhausted){
        if(pending||state.phase==='complete')
          return {action:'defer',delay:retryDelay(a.attempt-state.receiptAttempt)} as const;
        if(!task.cancel_requested_at&&task.attempt_no-task.resume_count<task.max_attempts)
          return {action:'retry'} as const;
      }
      // A failed acknowledgement retains the callback and assignment. An
      // explicit recovery can verify and resume that receipt without a POST.
      if(settled&&state.phase!=='complete'&&!interrupted){
        await this.finishBusinessStop(tx,task,state,code,retryable);
        return {action:'settled'} as const;
      }
      const cancelled=Boolean(task.cancel_requested_at)&&settled;
      await tx.query(`UPDATE task_attempts SET state=$3,finished_at=now(),error_code=$4
        WHERE task_id=$1 AND attempt_no=$2 AND state='running'`,
        [task.id,a.attempt,cancelled?'abandoned':'failed',cancelled?null:code]);
      await finalizeBusinessFailureTx(tx,task,cancelled?{state:'cancelled',errorCode:'TASK_CANCELLED'}:
        {state:'failed',errorCode:code,retryable});
      return {action:'settled'} as const;
    });
    if(!stop)return;
    if(stop.action==='retry')return 'default' as const;
    if(stop.action==='defer')return engine.defer(a,stop.delay);
    a.stepOutcome=stop.action==='settled'?'recorded':'stale';
    return stop.action==='settled';
  }
  /** Close a stopped business request without loading its source or using the caller's session. */
  async stopBusiness(a: Attempt, engine: TaskEngine, failure?: { code: string; retryable: boolean }): Promise<boolean | undefined> {
    if(failure&&a.task.kind===fileDocumentParseKind){
      const shared=await this.stopSharedReceipt(a,engine,failure);
      if(shared==='default')return;
      if(shared!==undefined)return shared;
    }
    if (!failure && !decode(a.task.external_reference)?.stopError) return;
    if (failure?.retryable && a.task.attempt_no-a.task.resume_count<a.task.max_attempts) return;
    const stop = await engine.runTransaction(async tx => {
      const task = await lockOwnedAttemptTx(tx,a);
      if (!task) return { action:'stale' } as const;
      let state: ParseState | undefined;
      try { state = decodeDocumentReference(task.external_reference??null); }
      catch { return; } // An invalid reference provides no request identity to release.
      if (!state || state.phase === 'failed' || state.phase === 'cancelled') return;
      if (state.phase === 'complete') {
        await this.releaseAssignment(tx,state);
        return;
      }
      if (failure?.retryable && !state.stopError && state.phase !== 'bound') return;
      const originalCode = state.stopError ?? failure?.code;
      if (!originalCode) return;
      const code = /^[A-Z][A-Z0-9_]{0,95}$/.test(originalCode) ? originalCode : 'TASK_EXECUTION_FAILED';
      if (state.phase === 'bound') {
        await this.finishBusinessStop(tx,task,state,code,failure?.retryable);
        return { action:'settled' } as const;
      }
      const receipt = await this.callbacks.receiptStatus(tx,state.requestId);
      if (!receipt || receipt.task_id !== task.id || receipt.fingerprint !== state.fingerprint
          || (state.jobId && state.jobId !== receipt.job_id)) throw new ManagedExtractionError('DOCUMENT_EXTRACTION_STATE_INVALID');
      if (receipt.terminal_state || receipt.remaining_ms <= 0) {
        await this.finishBusinessStop(tx,task,state,code);
        return { action:'settled' } as const;
      }
      const sendCancel = state.phase === 'job';
      if (sendCancel || !state.stopError) {
        // Commit cancellation intent before the one DELETE. The callback can still attach an unknown job ID.
        await this.saveState(tx,a,{...state,phase:sendCancel?'cancelling':state.phase,stopError:code});
      }
      return { action:'wait',state,code,sendCancel,remainingMs:receipt.remaining_ms } as const;
    });
    if (!stop) return;
    if (stop.action === 'stale') {
      a.stepOutcome = 'stale';
      return false;
    }
    if (stop.action === 'settled') {
      a.stepOutcome = 'recorded';
      return true;
    }
    const deadline = performance.now() + stop.remainingMs;
    if(identifiedParserIntent(stop.state)){
      const state=stop.state,status=await this.observeSubmission(a,state);
      if(status==='accepted'){
        await this.recordJob(a,state);
        return deferParserAttempt(engine,a,0);
      }
      if(status==='expired')return engine.recordOwnedFailure(a,async(tx,task)=>{
        const current=await this.confirmExpiredSubmission(tx,task,state);
        await this.finishBusinessStop(tx,task,current,stop.code);
      });
      return deferParserAttempt(engine,a,Math.min(submissionPollMs,stop.remainingMs));
    }
    if (stop.state.jobId && await this.observeStoppedJob(a,stop.state.requestId,stop.state.jobId,stop.sendCancel)) {
      return engine.recordOwnedFailure(a,async (tx,task) => {
        const state = decode(task.external_reference);
        if (!state || state.requestId !== stop.state.requestId || state.jobId !== stop.state.jobId
            || state.fingerprint !== stop.state.fingerprint) throw new ManagedExtractionError('DOCUMENT_EXTRACTION_STALE_ATTEMPT');
        await this.finishBusinessStop(tx,task,state,stop.code);
      });
    }
    // A known job keeps the normal status fallback. An unknown POST waits for its callback or deadline.
    const remaining = Math.max(0,Math.ceil(deadline-performance.now()));
    return deferParserAttempt(engine,a,stop.state.jobId ? Math.min(60_000,remaining) : remaining);
  }
  private async closeBound(a:Attempt,state:ParseState,error:ManagedExtractionError|DocumentPreparationError):Promise<never>{
    const cancelled=await transaction(this.pool,async tx=>{
      const task=await this.fence(tx,a);
      const current=decode(task.external_reference??null);
      if(current?.phase!=='bound'||current.requestId!==state.requestId||current.fingerprint!==state.fingerprint)
        throw new ManagedExtractionError('DOCUMENT_EXTRACTION_STALE_ATTEMPT');
      // Keep the task locked through settlement: no other attempt may advance this
      // known-unsubmitted receipt to intent while its admission is being released.
      if(task.cancel_requested_at){await this.releaseAssignment(tx,current);await this.cancelTask(tx,task,current);return true;}
      await this.recordParseFailure(tx,task,current,error.code,error.retryable);
      return false;
    });
    if(cancelled)throw new ManagedExtractionError('DOCUMENT_EXTRACTION_CANCELLED');
    throw error instanceof ManagedExtractionError ? error : new ManagedExtractionError(error.code,error.retryable,{cause:error});
  }
  private async deferAdmission(a: Attempt, state: ParseState, deferred: ParserExecutionDeferred): Promise<never> {
    if (!deferred.admission) throw deferred;
    const {reason,timeoutMs} = deferred.admission;
    const wait = state.admissionWait;
    const now = Date.now();
    // Keep the deadline for each wait reason if readiness changes or another Worker resumes the task.
    const deadline = wait?.[reason] ?? ((wait ? now : state.startedAt ?? now) + timeoutMs);
    const remaining = deadline-now;
    if (remaining <= 0) return this.closeBound(a,state,admissionTimeout(reason));
    if (wait?.reason !== reason) await this.setState(a,{...state,admissionWait:{...wait,reason,[reason]:deadline}});
    throw new ParserExecutionDeferred('admitting',Math.min(deferred.delayMs,remaining));
  }
  private async expireRemote(a:Attempt, state:ParseState):Promise<void>{
    const expired=await transaction(this.pool,async tx=>{
      const task=await this.fence(tx,a);
      const current=decode(task.external_reference??null);
      if(!current||current.requestId!==state.requestId||current.fingerprint!==state.fingerprint)
        throw new ManagedExtractionError('DOCUMENT_EXTRACTION_STALE_ATTEMPT');
      const inbox=await this.callbacks.forRequest(current.requestId,tx);
      // Callback delivery takes the same task lock before writing its receipt.
      if(!inbox?.expired||inbox.terminal_state)return;
      if(inbox.fingerprint!==current.fingerprint||inbox.task_id!==task.id)
        throw new ManagedExtractionError('DOCUMENT_EXTRACTION_STATE_INVALID');
      const node=await this.releaseAssignment(tx,current);
      const cancelled=Boolean(task.cancel_requested_at&&!current.timedOut);
      if(cancelled)await this.cancelTask(tx,task,current);
      else{
        // This attempt is abandoned. A worker crash before failure publication
        // must not let recovery interpret this reference as an automatic retry.
        await this.saveState(tx,a,{...current,phase:'failed',terminalError:'DOCUMENT_EXTRACTION_TIMEOUT'});
        await this.callbacks.consume(tx,current.requestId);
      }
      return {node, cancelled, jobId:current.phase==='job'||identifiedParserIntent(current)?current.jobId:undefined};
    });
    if(!expired)return;
    if(expired.node&&expired.jobId){
      // A prior cancellation already saved the cancelling phase. For a known
      // job still in the job phase, send one bounded DELETE after closing locally.
      try{
        const runtime=await this.nodes.runtime(expired.node);
        const context=await runtime.machine.context(AbortSignal.timeout(10000));
        await new DocumentExtractionClient(nodeDocumentConfig(expired.node),this.fetchImpl).cancel(expired.jobId,context);
      }catch{/* The timeout closes local work even if Docling cannot be reached. */}
    }
    throw new ManagedExtractionError(expired.cancelled?'DOCUMENT_EXTRACTION_CANCELLED':'DOCUMENT_EXTRACTION_TIMEOUT');
  }
  /** Persistent resource identity owns the source; a stored signed URL is only its locator. */
  private async submissionSource(a:Attempt,source:DocumentSource,snapshot:DocumentParserSnapshot,streamOwned:boolean):Promise<SubmissionSource>{
    const key=ownedObjectKey(source.url,this.config);
    if(key===undefined)return source;
    if(key!==snapshot.sourceResourceId)throw new ManagedExtractionError('DOCUMENT_SOURCE_RESOURCE_MISMATCH');
    const row=(await this.pool.query<{file_name:string;mime_type:string;object_key:string;object_version:string;storage_driver:string;storage_bucket:string;size_bytes:string}>(`SELECT r.file_name,r.mime_type,r.object_key,r.object_version,r.storage_driver,r.storage_bucket,r.size_bytes
      FROM resources r JOIN workspaces w ON w.id=$3 AND w.user_id=r.user_id AND w.state='ready'
      WHERE r.resource_id=$1 AND r.user_id=$2 AND r.status='ready'`,[snapshot.sourceResourceId,a.task.user_id,a.task.workspace_id])).rows[0];
    if(!row||row.object_key!==key||row.storage_driver!=='aliyun-oss'||row.storage_bucket!==this.config.storageAliyunOss?.bucket)
      throw new ManagedExtractionError('DOCUMENT_SOURCE_RESOURCE_UNAVAILABLE');
    const version=row.object_version.startsWith('oss-version:')?row.object_version.slice('oss-version:'.length):null;
    const versions=new URL(source.url).searchParams.getAll('versionId');
    if(version?versions.length!==1||versions[0]!==version:versions.length!==0)throw new ManagedExtractionError('DOCUMENT_SOURCE_RESOURCE_MISMATCH');
    if(streamOwned)return {url:source.url,fileName:row.file_name,mimeType:row.mime_type,sizeBytes:Number(row.size_bytes),
      open:signal=>this.storage.read(row.object_key,undefined,row.object_version,signal ?? a.signal)};
    if(!this.storage.signUrl)throw new ManagedExtractionError('DOCUMENT_SOURCE_RESOURCE_UNAVAILABLE');
    const url=await this.storage.signUrl(row.object_key,3600,{version:row.object_version});
    return {url,fileName:row.file_name,mimeType:row.mime_type};
  }
  async parse(a:Attempt,source:DocumentSource,snapshot:DocumentParserSnapshot,save:SaveArtifacts):Promise<SavedExtraction>;
  async parse(a:Attempt,source:DocumentSource,snapshot:DocumentParserSnapshot,original:NativeOriginal):Promise<void>;
  async parse(a:Attempt,source:DocumentSource,snapshot:DocumentParserSnapshot,output:SaveArtifacts|NativeOriginal):Promise<SavedExtraction|void>{
    a.diagnosticStage='document_source';
    const original = typeof output==='function' ? undefined : output;
    let externalSource = false;
    let previous=await this.state(a);
    if(previous?.stopError)throw new ManagedExtractionError(previous.stopError);
    if(previous?.terminalError)throw new ManagedExtractionError(previous.terminalError);
    if(previous?.phase==='failed'&&previous.timedOut)throw new ManagedExtractionError('DOCUMENT_EXTRACTION_TIMEOUT');
    let externalInbox:Awaited<ReturnType<DocumentCallbacks['forRequest']>>;
    if(previous&&['intent','job','cancelling'].includes(previous.phase)){
      externalInbox=await this.callbacks.forRequest(previous.requestId);
      if(externalInbox?.expired&&!externalInbox.terminal_state){
        await this.expireRemote(a,previous);
        previous=await this.state(a);
        externalInbox=previous&&await this.callbacks.forRequest(previous.requestId);
      }
    }
    const resume=previous?.phase==='job'||previous?.phase==='cancelling';
    if(identifiedParserIntent(previous)){
      a.diagnosticStage='document_parser';
      if(externalInbox?.terminal_state)throw new ParserExecutionDeferred('external',0);
      return this.recoverSubmission(a,previous);
    }
    if(previous?.phase==='intent')throw new ManagedExtractionError('DOCUMENT_EXTRACTION_SUBMISSION_UNKNOWN');
    if(previous?.phase==='bound'){
      if(await this.cancellationRequested(this.pool,a))
        return this.closeBound(a,previous,new ManagedExtractionError('DOCUMENT_EXTRACTION_CANCELLED'));
      const wait = previous.admissionWait, deadline = wait?.[wait.reason];
      if(wait && deadline !== undefined && Date.now()>=deadline)
        return this.closeBound(a,previous,admissionTimeout(wait.reason));
    }
    const fingerprint=digest(canonical({sourceUrl:source.url,fileName:source.fileName,
      mime:source.mimeType,sourceResourceId:snapshot.sourceResourceId,parseRunId:snapshot.parseRunId,
      ...(original?.options && { nativeOptions: original.options })}));
    if(previous?.phase==='bound'&&previous.fingerprint!==fingerprint)
      return this.closeBound(a,previous,new ManagedExtractionError('DOCUMENT_EXTRACTION_SOURCE_CHANGED'));
    if(resume&&previous!.fingerprint!==fingerprint)throw new ManagedExtractionError('DOCUMENT_EXTRACTION_SOURCE_CHANGED');
    if(!resume)try{
      if (original) await original.validate?.();
      else {
        externalSource = ownedObjectKey(source.url,this.config)===undefined;
        if (externalSource) validateSourceUri(source.url,this.config);
      }
    }
    catch(error){
      const failure=preparationFailure(error);
      if(previous?.phase==='bound'&&failure)return this.closeBound(a,previous,failure);
      throw error;
    }
    const state:ParseState=resume||previous?.phase==='bound'?previous!:{phase:'bound',requestId:`${a.task.id}:parse:${a.attempt}`,fingerprint,startedAt:Date.now(),...(previous?.phase==='failed'?{retryFrom:previous.requestId}:{})};
    let providerFailure:DocumentExtractionError|undefined;
    let businessFailure: ReturnType<typeof preparationFailure>;
    const saveOutput = async (save: () => Promise<void>) => {
      try { await save(); }
      catch (error) {
        businessFailure = preparationFailure(error);
        throw error;
      }
    };
    const persist = async (response: ExtractionResponse, configHash: string, local: boolean) => {
      a.diagnosticStage='document_write_back';
      const began = performance.now();
      const content = response.results[0]!.content;
      const finish = async (tx:pg.PoolClient, save: () => Promise<void>, artifacts?: Pick<SavedExtraction,'canonicalUri'|'artifactUri'|'manifestUri'>) => {
        const task = await this.fence(tx,a);
        if (local && (task.cancel_requested_at || a.signal?.aborted ||
            (original?.canSubmit && !await original.canSubmit(tx))))
          throw new ManagedExtractionError('DOCUMENT_EXTRACTION_CANCELLED');
        await saveOutput(save);
        await this.saveState(tx,a,{...state,phase:'complete',...artifacts,...(local?{local:true}:{}),
          ...(a.task.kind===fileDocumentParseKind?{receiptAttempt:state.receiptAttempt??a.attempt}:{})});
        if (!local) await this.callbacks.consume(tx,state.requestId);
      };
      if (typeof output !== 'function') {
        // External document-store writes can take longer than a task heartbeat.
        // Prepare outside the task-row fence; the short save transaction verifies the durable result.
        if(output.prepareSave)await saveOutput(()=>output.prepareSave!(content,response.results[0]!));
        await transaction(this.pool,tx=>finish(tx,()=>output.save(tx,content,response.results[0]!)));
        documentStage('write_back',(performance.now()-began)/1000);
        return;
      }
      const contentHash=digest(content),raw=JSON.stringify(response),rawHash=digest(raw);
      const prefix=`extractions/${snapshot.sourceResourceId}/${snapshot.parseRunId}`;
      const canonicalUri=`${prefix}/${contentHash}.md`,artifactUri=`${prefix}/${rawHash}.json.gz`,manifestUri=`${prefix}/${rawHash}.assets.json`;
      await this.put(canonicalUri,content,'text/markdown');await this.put(artifactUri,await promisify(gzip)(Buffer.from(raw)),'application/gzip');
      await this.put(manifestUri,JSON.stringify((response.results[0] as ExtractionDocument).kb.uploaded_resources),'application/json');
      const saved:SavedExtraction={response,content,contentHash,canonicalUri,artifactUri,manifestUri,
        requestId:state.requestId,fingerprint,configHash,provider:local?'local':'xberg'};
      await transaction(this.pool,tx=>finish(tx,()=>output(tx,saved),{canonicalUri,artifactUri,manifestUri}));
      documentStage('write_back',(performance.now()-began)/1000);
      return saved;
    };
    // An existing remote receipt must finish on its original route. A fresh
    // owned upload may be completed without creating a parser assignment.
    if (!previous && configuredDocumentAck(this.config.processingNodes)) {
      const candidate = original ? { ...source, open: original.open, sizeBytes: original.sizeBytes }
        : await this.submissionSource(a,source,snapshot,true);
      const format = lightweightFormat(candidate);
      if (format && candidate.open) {
        a.diagnosticStage='document_probe';
        const began = performance.now();
        const result = await probeDocument(format,candidate.open,candidate.sizeBytes,a.signal);
        documentStage('probe',(performance.now()-began)/1000);
        observeTaskMetrics(currentApplicationMetrics(), metrics => metrics.recordDocumentProbe?.(result.reason));
        if (result.reason === 'extracted') {
          await original?.validate?.();
          // The lightweight reader verifies the PDF signature. The caller's
          // canSubmit check still fences changes to a chat's pinned original.
          const content = format === 'pdf' ? result.pages.join('\n\n')+'\n' : result.pages[0]!;
          const resultDocument: ExtractionDocument = {
            input_index:0, source_resource_id:snapshot.sourceResourceId, parse_run_id:snapshot.parseRunId,
            content, content_format:'kb-markdown-v1', mime_type:format==='pdf'?'application/pdf':candidate.mimeType, extraction_method:'native',
            pages:result.pages.map((text,index)=>({page_number:index+1,content:text})), tables:[], images:[],
            metadata:{additional:{engine:'server-lightweight'},pages:{total_count:result.pages.length,returned_count:result.pages.length}},
            kb:{version:1,uploaded_resources:[]},
          };
          try {
            return await persist({summary:{inputs:1,results:1,errors:0},results:[resultDocument],errors:[]},
              digest('server-lightweight-v1'),true);
          } catch(error) {
            throw businessFailure ?? preparationFailure(error) ?? error;
          }
        }
        if (result.pageCount) state.pageCount = result.pageCount;
        if (a.signal?.aborted) throw new ManagedExtractionError('DOCUMENT_EXTRACTION_CANCELLED');
      }
    }
    a.diagnosticStage='document_admission';
    // Existing bound attempts keep their request identity and any assignment.
    if(!resume&&previous?.phase!=='bound') {
      state.startedAt = Date.now();
      await this.setState(a,state);
    }
    const complete = async (node:ProcessingNode, context?:ParserContext) => {
        a.diagnosticStage='document_parser';
        const extraction=nodeDocumentConfig(node);
        // The ACK Docling service accepts file bytes. Registered URI parsers
        // keep their existing protocol and assigned endpoint.
        const streamInput = Boolean(node.ackPool && !original);
        const contexts=[{source_resource_id:snapshot.sourceResourceId,parse_run_id:snapshot.parseRunId}];
        let response:ExtractionResponse;
        let requestSource:SubmissionSource=source;
        try{
          const inbox=!context ? externalInbox : await this.callbacks.forRequest(state.requestId);
          if(inbox?.terminal_state){
            // Leave the active machine before resolving a shared terminal receipt.
            if(context&&a.task.kind===fileDocumentParseKind)throw new ParserExecutionDeferred('external',0);
            if(inbox.job_id!==state.jobId)throw new DocumentExtractionError('DOCUMENT_CALLBACK_JOB_CONFLICT','unknown');
            if(state.timedOut||await transaction(this.pool,tx=>this.cancellationRequested(tx,a)))throw new DocumentExtractionError('DOCUMENT_EXTRACTION_CANCELLED','settled',false,undefined,inbox.terminal_state);
            if(inbox.terminal_state!=='completed')throw new DocumentExtractionError('DOCUMENT_EXTRACTION_FAILED','settled',inbox.terminal_state==='failed');
            if(!inbox.result)throw new DocumentExtractionError('DOCUMENT_CALLBACK_RESULT_MISSING','unknown');
            response=inbox.result;
          }else{
          if(!context)throw new ManagedExtractionError('DOCUMENT_CALLBACK_RESULT_MISSING');
          if(resume&&inbox?.expired)throw new ParserExecutionDeferred('external',0);
          if(!resume&&state.startedAt!==undefined)documentStage('node_admission',(Date.now()-state.startedAt)/1000);
          if(!resume)try{
            a.diagnosticStage='document_source';
            if(original)await original.validateContent?.();
            else if(streamInput && externalSource) {
              const signal = a.signal ? AbortSignal.any([context.signal,a.signal]) : context.signal;
              requestSource={...source,...await stageExternalDocument(source.url,this.config,signal)};
            } else requestSource=await this.submissionSource(a,source,snapshot,streamInput);
          }catch(error){
            const failure=preparationFailure(error);
            throw new DocumentExtractionError(failure?.code??'DOCUMENT_SOURCE_RESOURCE_UNAVAILABLE','settled',failure?.retryable??true,undefined,undefined,{cause:error});
          }
          a.diagnosticStage='document_parser';
          const prepared=await transaction(this.pool,async tx=>{await this.fence(tx,a);return this.callbacks.prepare(tx,{requestId:state.requestId,fingerprint,taskId:a.task.id,contexts,timeoutMs:extraction.timeoutMs,maxResponseBytes:extraction.maxResponseBytes});});
          const nativeOptions = node.ackPool && lightweightFormat(requestSource)==='pdf'
            ? { ...original?.options, ocrEnabled: original?.options?.ocrEnabled ?? true, nativeFastPath: true }
            : original?.options;
          response=await new DocumentExtractionClient(extraction,this.fetchImpl).extract([{
            ...requestSource,
            source_resource_id:snapshot.sourceResourceId,parse_run_id:snapshot.parseRunId,
          }],context,{
            openOriginal:original?.open ?? requestSource.open,
            nativeOptions,
            exportImages:streamInput ? true : undefined,
            beforeSubmit:async()=>{
              if (original) try { await original.validate?.(); }
              catch (error) { if (error instanceof DocumentPreparationError) throw new DocumentExtractionError(error.code,'settled',false,undefined,undefined,{cause:error}); throw error; }
              const intent=await transaction(this.pool,async tx=>{
              await this.fence(tx,a);
              const row=(await tx.query('SELECT external_reference FROM tasks WHERE id=$1',[a.task.id])).rows[0];
              const current=decode(row?.external_reference);
              if(current?.phase!=='bound'||current.requestId!==state.requestId||current.fingerprint!==state.fingerprint)
                throw new DocumentExtractionError('DOCUMENT_EXTRACTION_SUBMISSION_UNKNOWN','unknown');
              try{
                if(original?.canSubmit && !await original.canSubmit(tx))throw new DocumentExtractionError('DOCUMENT_EXTRACTION_CANCELLED','settled');
              }catch(error){
                const failure=preparationFailure(error);
                if(failure)throw new DocumentExtractionError(failure.code,'settled',failure.retryable,undefined,undefined,{cause:error});
                throw error;
              }
              if(await this.cancellationRequested(tx,a))throw new DocumentExtractionError('DOCUMENT_EXTRACTION_CANCELLED','settled');
              // Startup/queueing can outlast a signed URL. Recheck before recording
              // intent so an expired source never becomes an ambiguous submission.
              try{if (!original && !requestSource.open) validateSourceUri(requestSource.url,this.config);}
              catch(error){if(error instanceof DocumentPreparationError)throw new DocumentExtractionError(error.code,'settled',error.retryable,undefined,undefined,{cause:error});throw error;}
              const identified=node.ackPool&&extraction.mode==='async'?await this.callbacks.identifySubmission(tx,state.requestId):undefined;
              if((identified??await this.callbacks.forRequest(state.requestId,tx))?.expired)
                throw new DocumentExtractionError('DOCUMENT_EXTRACTION_TIMEOUT','settled');
              await this.nodes.markStarted(state.requestId,tx);
              const next:ParseState={...state,phase:'intent'};
              if(identified){
                next.jobId=identified.id;
                next.submitBy=Math.min(Date.now()+submissionWindowMs,identified.deadline_at.getTime());
              }
              await this.saveState(tx,a,next);
              return next;
            });
              Object.assign(state,intent);
              if(identifiedParserIntent(state))return {jobId:state.jobId,submitBy:state.submitBy};
            },
            submitted:async jobId=>{await this.recordJob(a,{...state,jobId});state.phase='job';state.jobId=jobId;},
            cancellation:()=>this.cancellation(a,state),
            callbackUrl:prepared.url,singleStep:true, deadlineAt:prepared.row.deadline_at.getTime(),
            received:async(jobId,result)=>{
              const token=new URL(prepared.url).pathname.split('/').at(-1)!;
              await this.callbacks.receive(prepared.row.id,token,{event:'extraction.completed',event_id:digest(jobId),job_id:jobId,state:'completed',result});
              if(!(await this.callbacks.forRequest(state.requestId))?.terminal_state)throw new ParserExecutionDeferred('external',0);
              if(a.task.kind===fileDocumentParseKind)throw new ParserExecutionDeferred('external',0);
            },
          },resume?state.jobId:undefined);
          }
          if(await this.cancellation(a,state))throw new DocumentExtractionError('DOCUMENT_EXTRACTION_CANCELLED','settled',false,undefined,'completed');
          if(response.summary.errors||response.results.length!==1) {
            const failure = documentFileFailure(response);
            if (failure.retryable && /\.(?:docx|xlsx|pptx)$/iu.test(source.fileName)) {
              // The persisted source/version is the only evidence that can make
              // an ambiguous conversion/upload failure a permanent input error.
              const candidate = original ?? await this.submissionSource(a,source,snapshot,true).catch(()=>undefined);
              if (candidate?.open && candidate.sizeBytes !== undefined) {
                const probe = await probeDocument('office',candidate.open,candidate.sizeBytes,a.signal);
                if (probe.reason === 'office_invalid') throw new DocumentExtractionError('DOCUMENT_EXTRACTION_INPUT_INVALID','settled');
              }
            }
            throw failure;
          }
          if(Buffer.byteLength(response.results[0]!.content)>DOCUMENT_CANONICAL_MAX_BYTES)throw new DocumentExtractionError('DOCUMENT_EXTRACTION_CONTENT_TOO_LARGE','settled');
        }catch(error){
          if(error instanceof DocumentExtractionError){
            if(identifiedParserIntent(state)&&(error.outcome==='unknown'||error.code==='DOCUMENT_EXTRACTION_SUBMISSION_TIMEOUT'))
              throw new ParserExecutionDeferred('external',0);
            providerFailure=error;
          }
          throw error;
        }
        finally { await requestSource.cleanup?.().catch(() => undefined); }
        observeDocling(response.results[0] as ExtractionDocument);
        return persist(response,extraction.configHash,false);
    };
    try{
      if(resume&&externalInbox?.terminal_state&&!externalInbox.consumed){
        // A persisted terminal receipt needs no parser call. Finish it even if
        // Redis lost the active job, then clear the original assignment.
        const shared=a.task.kind===fileDocumentParseKind;
        if(shared)Object.assign(state,await this.confirmSharedReceipt(a,state));
        const saved=await complete(await this.nodes.assigned(state.requestId,shared));
        if(!shared)await this.acknowledgeCompleted(a);
        return saved;
      }
      return await this.nodes.withNode('document',{
        requestId:state.requestId,taskId:a.task.id,fenceBind:tx=>this.fence(tx,a),fingerprint,resume,
        retryFrom:state.retryFrom,recoverAdmission:previous?.phase==='bound',admissionSignal:a.signal,step:true,
        preferRegistered:externalSource,
      },(context,node)=>complete(node,context));
    }catch(error){
      if(error instanceof ParserExecutionDeferred){
        if(state.phase==='bound'&&error.phase==='admitting')return this.deferAdmission(a,state,error);
        throw error;
      }
      const settled=providerFailure;
      if(settled?.outcome==='settled'){
        if(settled.code==='DOCUMENT_EXTRACTION_CANCELLED')await this.settleCancellation(a,state,settled.terminalState);
        else await transaction(this.pool,async tx=>{
          const task=await this.fence(tx,a);
          await this.recordParseFailure(tx,task,state,settled.code,settled.retryable);
        });
        throw new ManagedExtractionError(settled.code,settled.retryable,{cause:settled});
      }
      const failure=businessFailure??preparationFailure(error)??
        (error instanceof ParserMachineError ? new ManagedExtractionError(error.code,!['DOCUMENT_PARSER_DUPLICATE','DOCUMENT_PARSER_CONFLICT'].includes(error.code),{cause:error})
        : new ManagedExtractionError('DOCUMENT_EXTRACTION_UNKNOWN',true,{cause:error}));
      if(!resume&&(!failure.retryable||a.task.attempt_no-a.task.resume_count>=a.task.max_attempts)){
        const current=await this.state(a);
        if(current?.phase==='bound'&&current.requestId===state.requestId)return this.closeBound(a,current,failure);
      }
      throw failure;
    }
  }
}
