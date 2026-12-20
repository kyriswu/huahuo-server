import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { DomainError, transaction, type Scope } from '../identity/store.js';
import type { TaskEngine } from '../tasks/engine.js';
import type { Attempt } from '../tasks/execution.js';
import { lockOwnedAttemptTx } from '../tasks/lifecycle.js';
import { hash } from '../tasks/model.js';
import { finalizeUnsuccessfulTaskTx } from '../tasks/reservations.js';
import { savedHuoxReply, streamHuox } from './agent.js';
import type { AgentTurnRow } from './agent-turns.js';
import { committedAttachmentReceipts } from './attachments.js';

interface Turn extends AgentTurnRow {session_valid:boolean}
const generationTimeoutMs=250_000;
const settlementTimeoutMs=6*60_000;
// Nine existing task attempts span the 300-second Agent Pod termination grace.
const dispatchRetryMs=45_000;

/** The generation worker is occupied only after every attachment is ready.
 * A claimed run is never dispatched again, even if its stream is lost. */
export class AgentReplyJobs {
  constructor(private readonly pool:pg.Pool,private readonly origin?:string) {}

  private async load(a:Attempt) {
    const {rows:[row]}=await this.pool.query<Turn>(`SELECT m.*,c.deleted_at,
      EXISTS (SELECT 1 FROM user_sessions s JOIN users u ON u.id=s.user_id WHERE s.id=m.session_id AND s.user_id=m.user_id
        AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp() AND u.status='active' AND u.deleted_at IS NULL) AS session_valid
      FROM chat_turns m JOIN chat_conversations c ON c.id=m.conversation_id AND c.user_id=m.user_id
      WHERE m.run_id=$1 AND m.user_id=$2 AND m.agent_request IS NOT NULL`,[a.task.id,a.task.user_id]);
    return row;
  }

  private async dispatchIntent(a:Attempt,row:Turn) {
    return transaction(this.pool,async tx=>{
      const task=await lockOwnedAttemptTx(tx,a);
      if(!task||task.cancel_requested_at||task.external_state!=='none')return undefined;
      const items=await committedAttachmentReceipts(tx,row.user_id,{
        threadId:row.conversation_id,messageId:row.run_id,attachments:row.agent_request.attachments,
      });
      if(items.some(item=>item.state!=='ready'))
        throw new DomainError(409,'CHAT_ATTACHMENT_PARSE_FAILED');
      const dispatchId=randomUUID();
      // Nothing external has yet happened. A new attempt may replace this
      // token, fencing any delayed request from the old attempt.
      await tx.query('UPDATE tasks SET external_reference=$2 WHERE id=$1',[task.id,'huox-intent:'+dispatchId]);
      return dispatchId;
    });
  }

  private async clearDispatch(tx:pg.PoolClient,row:Turn) {
    await tx.query("UPDATE tasks SET external_state='none' WHERE id=$1",[row.run_id]);
    await tx.query('UPDATE chat_conversations SET agent_inflight=NULL WHERE id=$1 AND agent_inflight=$2',
      [row.conversation_id,row.run_id]);
  }

  private async failClaimed(a:Attempt,engine:TaskEngine,row:Turn,code:string,cancelled=false) {
    return engine.recordOwnedFailure(a,async(tx,task)=>{
      await this.clearDispatch(tx,row);
      await tx.query("UPDATE task_attempts SET state='failed',error_code=$3,finished_at=now() WHERE task_id=$1 AND attempt_no=$2",
        [task.id,a.attempt,code]);
      const state=cancelled?'cancelled':'failed';
      await finalizeUnsuccessfulTaskTx(tx,{...task,external_state:'none'},state==='cancelled'
        ?{state,errorCode:code}:{state,errorCode:code,retryable:false});
    });
  }

  private finish(a:Attempt,engine:TaskEngine,row:Turn,answer:string) {
    if(row.deleted_at)return this.failClaimed(a,engine,row,'CHAT_CONVERSATION_DELETED',true);
    // The canonical reply and tool history already belong to Mastra. The
    // existing task result needs only a digest and size.
    return engine.finish(a,hash(answer),Buffer.byteLength(answer),tx=>this.clearDispatch(tx,row));
  }

  private async reconcile(a:Attempt,engine:TaskEngine,row:Turn,scope:Scope) {
    if(!row.agent_claimed_at)return engine.fail(a,'CHAT_AGENT_CLAIM_MISSING',false);
    const result=this.origin?await savedHuoxReply(this.origin,scope,row.conversation_id,row.run_id,a.signal)
      .catch(()=>undefined):undefined;
    if(result) {
      if(result.text.trim()&&['stop','length'].includes(result.reason))
        return this.finish(a,engine,row,result.text);
      return this.failClaimed(a,engine,row,result.reason==='abort'?'CHAT_AGENT_CANCELLED':'CHAT_AGENT_INCOMPLETE',
        result.reason==='abort'||Boolean(row.deleted_at));
    }
    if(Date.now()-row.agent_claimed_at.getTime()>=settlementTimeoutMs)
      return this.failClaimed(a,engine,row,'CHAT_AGENT_OUTCOME_UNKNOWN',Boolean(row.deleted_at||a.task.cancel_requested_at));
    return engine.defer(a,5000);
  }

  async execute(a:Attempt,engine:TaskEngine) {
    const row=await this.load(a);
    if(!row)return engine.fail(a,'CHAT_CONVERSATION_NOT_FOUND',false);
    const scope:Scope={userId:row.user_id,sessionId:row.session_id,authMethod:row.auth_method,traceId:a.task.trace_id};
    if(row.agent_claimed_at)return this.reconcile(a,engine,row,scope);
    if(row.deleted_at)return engine.fail(a,'CHAT_CONVERSATION_NOT_FOUND',false);
    if(!row.session_valid)return engine.fail(a,'AUTH_SESSION_EXPIRED',false);
    if(!this.origin)return engine.fail(a,'CHAT_AGENT_UNAVAILABLE',false);
    let dispatchId:string|undefined;
    try {dispatchId=await this.dispatchIntent(a,row);}
    catch(error) {
      if(error instanceof DomainError)return engine.fail(a,error.code,false);
      throw error;
    }
    if(!dispatchId)return engine.fail(a,'CHAT_AGENT_DISPATCH_STALE',false);
    const timeout=AbortSignal.timeout(generationTimeoutMs);
    const signal=a.signal?AbortSignal.any([a.signal,timeout]):timeout;
    let answer='';
    try {
      for await(const delta of streamHuox(this.origin,scope,row.conversation_id,row.input_text,signal,
        {...row.agent_request,runId:row.run_id,dispatchId}))answer+=delta;
    } catch(error) {
      const current=await this.load(a);
      if(!current)return engine.fail(a,'CHAT_CONVERSATION_NOT_FOUND',false);
      const code=error instanceof DomainError?error.code:'CHAT_OUTCOME_UNKNOWN';
      if(current.agent_claimed_at) {
        if(['CHAT_AGENT_REJECTED','CHAT_AGENT_CANCELLED','CHAT_AGENT_INCOMPLETE'].includes(code))
          return this.failClaimed(a,engine,current,code,code==='CHAT_AGENT_CANCELLED'||Boolean(current.deleted_at));
        // A network interruption after claiming is a history reconciliation,
        // never a second model execution.
        return engine.fail(a,'CHAT_AGENT_OUTCOME_UNKNOWN',false);
      }
      return engine.fail(a,code==='CHAT_AGENT_REJECTED'?code:'CHAT_AGENT_UNAVAILABLE',code!=='CHAT_AGENT_REJECTED',dispatchRetryMs);
    }
    const current=await this.load(a);
    if(!current?.agent_claimed_at)return engine.fail(a,'CHAT_AGENT_CLAIM_MISSING',false);
    return this.finish(a,engine,current,answer);
  }
}
