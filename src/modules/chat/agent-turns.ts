import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { canonical } from '../../lib/crypto.js';
import { resolveTraceId } from '../../lib/trace.js';
import { assertScope, DomainError, lock, transaction, type Scope } from '../identity/store.js';
import { enqueueIntent, event, terminal, type TaskRow, type TaskState } from '../tasks/model.js';
import { finalizeUnsuccessfulTaskTx } from '../tasks/reservations.js';
import { committedAttachmentReceipts, type AttachmentPointer, type ChatAttachments } from './attachments.js';
import { agentReplyKind, maxMaterialChars } from './model.js';

export interface AgentMaterials {
  attachments: AttachmentPointer[];
  assetReference?: {contentAssetId:string;sourceMessageId?:string};
}
export interface AgentTurnInput extends AgentMaterials {
  threadId: string;
  runId: string;
  prompt: string;
}
export interface AgentTurnRef { threadId:string; runId:string }
export interface AgentTurnRow {
  run_id:string;
  conversation_id:string;
  user_id:string;
  session_id:string;
  auth_method:'bearer'|'cookie';
  input_text:string;
  agent_request:AgentMaterials;
  agent_claimed_at:Date|null;
  attachment_task_ids:string[];
  created_at:Date;
  deleted_at:Date|null;
}
interface StatusRow extends AgentTurnRow {
  state:TaskState;
  error_code:string|null;
  waiting:boolean;
}

function normalize(input: AgentTurnInput): AgentTurnInput {
  const attachments=input.attachments.map(pointer=>({
    resourceId:pointer.resourceId.toLowerCase(),
    ...(pointer.sourceMessageId && {sourceMessageId:pointer.sourceMessageId.toLowerCase()}),
  }));
  if (!input.prompt.trim() || input.prompt.includes('\0') || [...input.prompt].length>maxMaterialChars ||
      !attachments.length || attachments.length>9 || new Set(attachments.map(item=>item.resourceId)).size!==attachments.length)
    throw new DomainError(400,'CHAT_ATTACHMENT_INVALID');
  const asset=input.assetReference;
  return {threadId:input.threadId.toLowerCase(),runId:input.runId.toLowerCase(),prompt:input.prompt,attachments,
    ...(asset && {assetReference:{contentAssetId:asset.contentAssetId.toLowerCase(),
      ...(asset.sourceMessageId && {sourceMessageId:asset.sourceMessageId.toLowerCase()})}})};
}

export class ChatAgentTurns {
  constructor(private readonly pool:pg.Pool,private readonly attachments:ChatAttachments) {}

  private async view(tx:pg.PoolClient,scope:Scope,threadId:string,runId?:string) {
    const {rows:[row]}=await tx.query<StatusRow>(`SELECT m.*,c.deleted_at,t.state,t.error_code,
      EXISTS (SELECT 1 FROM tasks child WHERE child.id=ANY(m.attachment_task_ids)
        AND child.user_id=m.user_id AND child.state NOT IN ('succeeded','failed','cancelled')) AS waiting
      FROM chat_turns m JOIN tasks t ON t.id=m.run_id AND t.user_id=m.user_id
      JOIN chat_conversations c ON c.id=m.conversation_id AND c.user_id=m.user_id AND c.deleted_at IS NULL
      WHERE m.conversation_id=$1 AND m.user_id=$2 AND t.kind=$3 AND ($4::uuid IS NULL OR m.run_id=$4)
      ORDER BY m.turn_no DESC LIMIT 1`,[threadId,scope.userId,agentReplyKind,runId??null]);
    if(!row)throw new DomainError(404,'CHAT_AGENT_TURN_NOT_FOUND');
    const items=await committedAttachmentReceipts(tx,scope.userId,{
      threadId:row.conversation_id,messageId:row.run_id,attachments:row.agent_request.attachments,
    });
    const state=terminal(row.state)?row.state:row.agent_claimed_at?'generating':row.waiting?'preparing':'queued';
    return {threadId:row.conversation_id,runId:row.run_id,prompt:row.input_text,
      state,createdAt:row.created_at.toISOString(),errorCode:row.error_code,attachments:items,
      ...(row.agent_request.assetReference && {assetReference:row.agent_request.assetReference})};
  }

  private async existingTurn(tx:pg.PoolClient,scope:Scope,input:AgentTurnInput) {
    const {threadId,runId,prompt,...materials}=input;
    const {rows:[prior]}=await tx.query<AgentTurnRow>(`SELECT * FROM chat_turns WHERE run_id=$1`,[runId]);
    if (!prior) return undefined;
    if(prior.user_id!==scope.userId||prior.conversation_id!==threadId||prior.input_text!==prompt||
      !prior.agent_request||canonical(prior.agent_request)!==canonical(materials))
      throw new DomainError(409,'CHAT_AGENT_TURN_CONFLICT');
    return this.view(tx,scope,threadId,runId);
  }

  async submit(scope:Scope,raw:AgentTurnInput) {
    const input=normalize(raw);
    const {threadId,runId,prompt,...materials}=input;
    const preflight=await transaction(this.pool,async tx=>{
      await assertScope(tx,scope);
      if((await tx.query('SELECT 1 FROM chat_conversation_deletions WHERE id=$1',[threadId])).rowCount)
        throw new DomainError(404,'CHAT_CONVERSATION_NOT_FOUND');
      const prior=await this.existingTurn(tx,scope,input);
      if(prior)return {kind:'existing',prior} as const;
      return {kind:'new',images:await this.attachments.imageSources(tx,scope,materials.attachments.map(item=>item.resourceId))} as const;
    });
    if(preflight.kind==='existing')return preflight.prior;
    await this.attachments.checkImages(preflight.images);
    return transaction(this.pool,async tx=>{
      await assertScope(tx,scope);
      await lock(tx,'chat-conversation:'+threadId);
      if((await tx.query('SELECT 1 FROM chat_conversation_deletions WHERE id=$1',[threadId])).rowCount)
        throw new DomainError(404,'CHAT_CONVERSATION_NOT_FOUND');
      const title=[...prompt.replace(/^所选能力：[^\r\n]*\r?\n/u,'').trim()].slice(0,48).join('')||'新聊天';
      await tx.query(`INSERT INTO chat_conversations(id,user_id,title) VALUES($1,$2,$3) ON CONFLICT(id) DO NOTHING`,
        [threadId,scope.userId,title]);
      const {rows:[conversation]}=await tx.query<{next_turn:number}>(`SELECT next_turn FROM chat_conversations
        WHERE id=$1 AND user_id=$2 AND deleted_at IS NULL FOR UPDATE`,[threadId,scope.userId]);
      if(!conversation)throw new DomainError(404,'CHAT_CONVERSATION_NOT_FOUND');
      const prior=await this.existingTurn(tx,scope,input);
      if(prior)return prior;
      if((await tx.query(`SELECT 1 FROM chat_turns m JOIN tasks t ON t.id=m.run_id AND t.user_id=m.user_id
        WHERE m.conversation_id=$1 AND m.user_id=$2 AND t.state NOT IN ('failed','succeeded','cancelled') LIMIT 1`,
        [threadId,scope.userId])).rowCount)throw new DomainError(409,'CHAT_REPLY_IN_PROGRESS');
      const items=await this.attachments.acceptForTurn(tx,scope,{threadId,messageId:runId,attachments:materials.attachments},preflight.images);
      const dependencies=[...new Set(items.flatMap(item=>item.state==='processing'&&item.taskId?[item.taskId]:[]))];
      await tx.query(`INSERT INTO chat_turns(run_id,conversation_id,user_id,message_id,assistant_id,turn_no,
        session_id,auth_method,input_type,input_text,agent_request,attachment_task_ids)
        VALUES($1,$2,$3,$1,$4,$5,$6,$7,'text',$8,$9::jsonb,$10::uuid[])`,[
        runId,threadId,scope.userId,randomUUID(),conversation.next_turn,scope.sessionId,scope.authMethod??'bearer',
        prompt,JSON.stringify(materials),dependencies]);
      await tx.query(`UPDATE chat_conversations SET next_turn=next_turn+1,updated_at=clock_timestamp() WHERE id=$1`,[threadId]);
      // Only a ready turn consumes the generation queue. Deferred turns are
      // discovered by the child terminal transaction and the existing scheduler.
      await tx.query(`INSERT INTO tasks(id,user_id,kind,queue,state,trace_id,max_attempts)
        VALUES($1,$2,$3,'generation',$4,$5,9)`,[runId,scope.userId,agentReplyKind,
        dependencies.length?'waiting_external':'queued',resolveTraceId(scope.traceId)]);
      if(!dependencies.length)await enqueueIntent(tx,runId);
      await event(tx,runId);
      return this.view(tx,scope,threadId,runId);
    });
  }

  status(scope:Scope,input:{threadId:string;runId?:string}) {
    return transaction(this.pool,async tx=>{
      await assertScope(tx,scope);
      return this.view(tx,scope,input.threadId,input.runId);
    });
  }

  /** The ready Agent Pod exchanges a one-time dispatch token for ownership
   * immediately before entering the native stream handler. */
  claim(scope:Scope,input:AgentTurnRef & {dispatchId?:string;request?:AgentMaterials & {prompt:string}}) {
    return transaction(this.pool,async tx=>{
      const {rows:[task]}=await tx.query<TaskRow>(`SELECT * FROM tasks
        WHERE id=$1 AND user_id=$2 AND kind=$3 FOR UPDATE`,[input.runId,scope.userId,agentReplyKind]);
      if(!input.dispatchId) {
        // Native clients from before the asynchronous entry may still send
        // ready attachments. An admitted run ID cannot bypass its claim.
        await assertScope(tx,scope);
        if(task)throw new DomainError(409,'CHAT_AGENT_TURN_ALREADY_SUBMITTED');
        return {accepted:true as const};
      }
      if(!task||task.state!=='running'||task.external_state!=='none'||task.cancel_requested_at||
        task.external_reference!=='huox-intent:'+input.dispatchId||!input.request)
        throw new DomainError(409,'CHAT_AGENT_DISPATCH_STALE');
      const {prompt,...materials}=input.request;
      if(!(await tx.query(`SELECT s.id FROM user_sessions s JOIN users u ON u.id=s.user_id
        WHERE s.id=$1 AND s.user_id=$2 AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()
          AND u.status='active' AND u.deleted_at IS NULL FOR SHARE OF s`,[scope.sessionId,scope.userId])).rowCount)
        throw new DomainError(401,'AUTH_SESSION_EXPIRED');
      const claimed=await tx.query(`UPDATE chat_turns m SET agent_claimed_at=clock_timestamp()
        FROM tasks t
        WHERE m.run_id=$1 AND m.user_id=$2 AND m.conversation_id=$3 AND m.session_id=$4 AND m.auth_method=$5
          AND m.agent_claimed_at IS NULL AND m.input_text=$6 AND m.agent_request=$7::jsonb
          AND t.id=m.run_id AND t.lease_until>clock_timestamp()`,[input.runId,scope.userId,input.threadId,
        scope.sessionId,scope.authMethod??'bearer',prompt,JSON.stringify(materials)]);
      if(!claimed.rowCount)throw new DomainError(409,'CHAT_AGENT_DISPATCH_STALE');
      const active=await tx.query(`UPDATE chat_conversations SET agent_contacted=true,agent_inflight=$2
        WHERE id=$1 AND user_id=$3 AND deleted_at IS NULL AND agent_inflight IS NULL`,[input.threadId,input.runId,scope.userId]);
      if(!active.rowCount)throw new DomainError(409,'CHAT_AGENT_DISPATCH_STALE');
      await tx.query(`UPDATE tasks SET external_state='submitted',external_reference=$2 WHERE id=$1`,
        [input.runId,'huox:'+input.dispatchId]);
      await event(tx,input.runId);
      return {accepted:true as const};
    });
  }

  cancel(scope:Scope,input:AgentTurnRef) {
    return transaction(this.pool,async tx=>{
      await assertScope(tx,scope);
      const {rows:[task]}=await tx.query<TaskRow & {agent_claimed_at:Date|null}>(`SELECT t.*,m.agent_claimed_at FROM tasks t
        JOIN chat_turns m ON m.run_id=t.id AND m.user_id=t.user_id
        JOIN chat_conversations c ON c.id=m.conversation_id AND c.user_id=m.user_id AND c.deleted_at IS NULL
        WHERE t.id=$1 AND t.user_id=$2 AND t.kind=$3 AND c.id=$4 FOR UPDATE OF t`,
        [input.runId,scope.userId,agentReplyKind,input.threadId]);
      if(!task)throw new DomainError(404,'CHAT_AGENT_TURN_NOT_FOUND');
      if(terminal(task.state))return {cancelled:task.state==='cancelled',finished:true};
      if(task.agent_claimed_at) {
        await tx.query('UPDATE tasks SET cancel_requested_at=coalesce(cancel_requested_at,now()) WHERE id=$1',[task.id]);
        return {cancelled:false,finished:false};
      }
      // The API does not own a running worker attempt. Fence it using the
      // existing cancellation state and let the scheduler retire its lease.
      if(task.state==='running'||task.state==='cancel_requested') {
        if(task.state==='running') {
          await tx.query("UPDATE tasks SET state='cancel_requested',cancel_requested_at=now(),version=version+1,retryable=false WHERE id=$1",[task.id]);
          await event(tx,task.id);
        }
        return {cancelled:true,finished:false};
      }
      await finalizeUnsuccessfulTaskTx(tx,task,{state:'cancelled'});
      return {cancelled:true,finished:true};
    });
  }
}
