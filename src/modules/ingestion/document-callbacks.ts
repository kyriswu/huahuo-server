import type pg from 'pg';
import {randomBytes,randomUUID,timingSafeEqual} from 'node:crypto';
import type {AppConfig} from '../../config/config.js';
import {canonical,digest,seal,unseal} from '../../lib/crypto.js';
import {validateExtractionResponse,type ExtractionResponse,type FileContext} from '../../integrations/document-extraction.js';
import {DomainError,transaction} from '../identity/store.js';
import {enqueueIntent,event,extractOriginalKind,fileDocumentParseKind} from '../tasks/model.js';
import { parserRequestId } from './parser-task-continuation.js';
import {decodeDocumentReference,encodeDocumentReference} from './document-reference.js';
import { chatAttachmentKind, chatKind } from '../chat/model.js';

export interface CallbackInbox {
 id:string;request_id:string;task_id:string;job_id:string|null;
 contexts:FileContext[];terminal_state:'completed'|'failed'|'cancelled'|null;
 result:ExtractionResponse|null;result_hash:string|null;consumed:boolean;deadline_at:Date;
 max_response_bytes:number;token_hash:string;token_sealed:string;
 fingerprint:string;
}
type TimedInbox = CallbackInbox & { expired: boolean };
/** The callback token is per submission. Only a hash and encrypted retry copy are persisted. */
export class DocumentCallbacks {
 constructor(private readonly pool:pg.Pool,private readonly config:AppConfig){}
 async prepare(tx:pg.PoolClient,input:{requestId:string;fingerprint:string;taskId:string;contexts:FileContext[];timeoutMs:number;maxResponseBytes:number}){
  const baseUrl=this.config.apiServiceBaseUrl;
  if(!baseUrl)throw new DomainError(503,'API_SERVICE_ADDRESS_REQUIRED');
  let row=(await tx.query<CallbackInbox>('SELECT * FROM document_parse_callbacks WHERE request_id=$1',[input.requestId])).rows[0];
  const secret=this.config.appTokenSecret;
  if(!secret)throw new DomainError(503,'DOCUMENT_CALLBACK_SECRET_UNAVAILABLE');
  if(!row){
   const token=randomBytes(32).toString('base64url');
   row=(await tx.query<CallbackInbox>(`INSERT INTO document_parse_callbacks(id,request_id,task_id,token_hash,token_sealed,contexts,max_response_bytes,deadline_at,fingerprint)
    VALUES($1,$2,$3,$4,$5,$6,$7,now()+$8*interval '1 millisecond',$9) RETURNING *`,
    [randomUUID(),input.requestId,input.taskId,digest(token),seal(token,secret),JSON.stringify(input.contexts),input.maxResponseBytes,input.timeoutMs,input.fingerprint])).rows[0]!;
  }
  if(row.task_id!==input.taskId||row.fingerprint!==input.fingerprint||canonical(row.contexts)!==canonical(input.contexts))throw new DomainError(409,'DOCUMENT_CALLBACK_CONTEXT_CONFLICT');
  const token=unseal<string>(row.token_sealed,secret);
  const url=new URL(`internal/v1/document-parser/callbacks/${row.id}/${token}`,baseUrl+'/');
  const task=(await tx.query<{trace_id:string}>('SELECT trace_id FROM tasks WHERE id=$1',[row.task_id])).rows[0];
  if(!task)throw new DomainError(409,'DOCUMENT_CALLBACK_CONTEXT_CONFLICT');
  url.searchParams.set('traceId',task.trace_id);
  return {row,url:url.href};
 }
 async forRequest(requestId:string, db:Pick<pg.PoolClient,'query'>=this.pool){
  return (await db.query<TimedInbox>('SELECT *, deadline_at<=clock_timestamp() AS expired FROM document_parse_callbacks WHERE request_id=$1',[requestId])).rows[0];
 }
 async receiptStatus(db: pg.PoolClient, requestId: string) {
  type Status = Pick<CallbackInbox, 'task_id' | 'fingerprint' | 'job_id' | 'terminal_state' | 'consumed'> & { remaining_ms: number };
  return (await db.query<Status>(`SELECT task_id,fingerprint,job_id,terminal_state,consumed,
    (extract(epoch FROM (deadline_at-clock_timestamp()))*1000)::double precision AS remaining_ms
    FROM document_parse_callbacks WHERE request_id=$1`, [requestId])).rows[0];
 }
 /** Reserve the callback UUID as the Docling job ID together with the fenced intent. */
 async identifySubmission(tx:pg.PoolClient,requestId:string){
  const row=(await tx.query<Pick<TimedInbox,'id'|'deadline_at'|'expired'>>(`UPDATE document_parse_callbacks SET job_id=id::text
    WHERE request_id=$1 AND NOT consumed AND job_id IS NULL
    RETURNING id,deadline_at,deadline_at<=clock_timestamp() AS expired`,[requestId])).rows[0];
  if(!row)throw new DomainError(409,'DOCUMENT_CALLBACK_JOB_CONFLICT');
  return row;
 }
 async bindJob(tx:pg.PoolClient,requestId:string,jobId:string){
  const row=(await tx.query<CallbackInbox>('SELECT * FROM document_parse_callbacks WHERE request_id=$1 FOR UPDATE',[requestId])).rows[0];
  if(!row||(row.job_id&&row.job_id!==jobId))throw new DomainError(409,'DOCUMENT_CALLBACK_JOB_CONFLICT');
  if(row.job_id!==jobId)await tx.query('UPDATE document_parse_callbacks SET job_id=$2 WHERE id=$1',[row.id,jobId]);
 }
 async authorize(id:string,token:string){
  const row=(await this.pool.query<CallbackInbox & {kind:string|null}>('SELECT c.*,t.kind FROM document_parse_callbacks c LEFT JOIN tasks t ON t.id=c.task_id WHERE c.id=$1',[id])).rows[0];
  if(!row||row.token_hash.length!==64||!/^[A-Za-z0-9_-]{43}$/.test(token)||!timingSafeEqual(Buffer.from(row.token_hash),Buffer.from(digest(token))))throw new DomainError(404,'DOCUMENT_CALLBACK_NOT_FOUND');
  return row;
 }
 async receive(id:string,token:string,body:unknown){
  const initial=await this.authorize(id,token),b=body as Record<string,unknown>;
  if(!b||typeof b!=='object'||Array.isArray(b)||typeof b.job_id!=='string'||!/^[A-Za-z0-9_-]{1,128}$/.test(b.job_id)
   ||typeof b.event_id!=='string'||!/^[A-Za-z0-9_-]{1,128}$/.test(b.event_id)||!['completed','failed','cancelled'].includes(String(b.state))
   ||b.event!==`extraction.${String(b.state)}`)throw new DomainError(400,'DOCUMENT_CALLBACK_INVALID');
  if(Buffer.byteLength(JSON.stringify(body))>initial.max_response_bytes)throw new DomainError(413,'DOCUMENT_CALLBACK_TOO_LARGE');
  let result:ExtractionResponse|null=null;
  if(b.state==='completed'){
   const canContainPrintedImageSyntax = initial.kind===extractOriginalKind||initial.kind===fileDocumentParseKind||initial.kind===chatKind||initial.kind===chatAttachmentKind
     || (Boolean(this.config.processingNodes.documentAck) && (initial.kind==='text.ingest'||initial.kind==='rag.document-ingest'));
   try{result=validateExtractionResponse(b.result,initial.contexts,canContainPrintedImageSyntax);}catch{throw new DomainError(400,'DOCUMENT_CALLBACK_RESULT_INVALID');}
  }
  const jobId=b.job_id,resultHash=digest(canonical({job:b.job_id,state:b.state,result,error:b.error??null}));
  const received=await transaction(this.pool,async tx=>{
   // Task before inbox is the shared lock order with admission/defer/cancellation.
   const task=initial.task_id?(await tx.query('SELECT kind,state,external_reference,lease_until IS NULL OR lease_until<clock_timestamp() AS lease_expired FROM tasks WHERE id=$1 FOR UPDATE',[initial.task_id])).rows[0]:undefined;
   const row=(await tx.query<TimedInbox>('SELECT *, deadline_at<=clock_timestamp() AS expired FROM document_parse_callbacks WHERE id=$1 FOR UPDATE',[id])).rows[0];
   if(!row)throw new DomainError(404,'DOCUMENT_CALLBACK_NOT_FOUND');
   if(row.job_id&&row.job_id!==b.job_id)throw new DomainError(409,'DOCUMENT_CALLBACK_JOB_CONFLICT');
   const duplicate=Boolean(row.result_hash);
   if(duplicate&&row.result_hash!==resultHash)throw new DomainError(409,'DOCUMENT_CALLBACK_EVENT_CONFLICT');
   // Acknowledge a late delivery so Docling can discard it. Keep any receipt
   // already committed within the deadline available to its owning attempt.
   if(row.consumed || row.expired&&!duplicate)return {accepted:true,duplicate:true};
   let rebound=false;
   if(!row.consumed&&task&&['rag.document-ingest','text.ingest',extractOriginalKind,fileDocumentParseKind,chatKind,chatAttachmentKind].includes(task.kind)&&['running','waiting_external','reconciling','cancel_requested'].includes(task.state)){
    let reference;
    try{reference=decodeDocumentReference(task.external_reference);}catch{throw new DomainError(409,'DOCUMENT_CALLBACK_CONTEXT_CONFLICT');}
    // The authenticated inbox belongs to one immutable submission. A late callback
    // may be retained, but must never bind a different attempt or source fingerprint.
    if(reference?.requestId===row.request_id){
     if(reference.fingerprint!==row.fingerprint)throw new DomainError(409,'DOCUMENT_CALLBACK_CONTEXT_CONFLICT');
     if(reference.jobId&&reference.jobId!==b.job_id)throw new DomainError(409,'DOCUMENT_CALLBACK_JOB_CONFLICT');
     if(reference.stopError)result=null;
     if(reference.phase==='intent'&&!row.consumed){
      task.external_reference=encodeDocumentReference({...reference,phase:'job',jobId});
      // Preserve the active attempt/version and any cancellation request. This is
      // an accepted-job receipt, not ownership of the task or permission to POST.
      await tx.query("UPDATE tasks SET external_state='submitted',external_reference=$2 WHERE id=$1",[initial.task_id,task.external_reference]);
      rebound=true;
     }
    }
   }
   if(task?.kind==='chat.reply'){
    const conversation=(await tx.query(`SELECT c.deleted_at FROM chat_conversations c
      JOIN chat_turns m ON m.conversation_id=c.id WHERE m.run_id=$1 FOR SHARE OF c`,[initial.task_id])).rows[0];
    if(!conversation)throw new DomainError(404,'DOCUMENT_CALLBACK_NOT_FOUND');
    if(conversation.deleted_at){
     // A late job ID/terminal signal can settle cancellation without retaining the extracted text.
     result=null;
     if(!row.consumed)await tx.query('UPDATE tasks SET cancel_requested_at=coalesce(cancel_requested_at,now()) WHERE id=$1',[initial.task_id]);
    }
   }
   if(!duplicate)await tx.query(`UPDATE document_parse_callbacks SET job_id=$2,event_id=$3,terminal_state=$4,result=$5,result_hash=$6,received_at=now() WHERE id=$1`,[id,b.job_id,b.event_id,b.state,result?JSON.stringify(result):null,resultHash]);
   if((!duplicate||rebound)&&task&&['waiting_external','reconciling','cancel_requested'].includes(task.state)&&task.lease_expired){
    if(parserRequestId(task.external_reference)===row.request_id){
     await tx.query("UPDATE tasks SET state='reconciling',available_at=now() WHERE id=$1",[initial.task_id]);
     await enqueueIntent(tx,initial.task_id!);await event(tx,initial.task_id!);
    }
   }
   // PostgreSQL notification is a wakeup only; the durable inbox remains authoritative after disconnects.
   await tx.query("SELECT pg_notify('document_parser_callbacks',$1)",[row.request_id]);
   return {accepted:true,duplicate};
  });
  return received;
 }
 async consume(tx:pg.PoolClient,requestId:string){await tx.query('UPDATE document_parse_callbacks SET consumed=true,result=NULL WHERE request_id=$1',[requestId]);}
}
