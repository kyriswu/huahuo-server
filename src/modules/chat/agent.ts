import { DomainError, type Scope } from '../identity/store.js';
import { traceHeaders } from '../../lib/trace.js';
import type { AgentMaterials } from './agent-turns.js';

interface QueuedReply extends AgentMaterials {runId:string;dispatchId:string}
const identityHeaders=(scope:Scope)=>traceHeaders({
  'x-huahuo-user-id':scope.userId,'x-huahuo-session-id':scope.sessionId,
  'x-huahuo-auth-method':scope.authMethod??'bearer','x-trace-id':scope.traceId,
});

// Mastra server 1.87 /agents/:agentId/stream emits SSE-wrapped fullStream chunks.
// Forward only user-visible text. Tool payloads and reasoning never leave this client.
export async function* streamHuox(origin: string, scope: Scope, thread: string, text: string, signal: AbortSignal, queued?:QueuedReply) {
  const headers=identityHeaders(scope);
  headers.set('content-type','application/json');
  headers.set('accept','text/event-stream');
  if(queued)headers.set('x-huahuo-chat-dispatch',queued.dispatchId);
  const messages=queued?[{id:queued.runId,role:'user',parts:[{type:'text',text}],metadata:{
    attachments:queued.attachments,...(queued.assetReference && {assetReference:queued.assetReference}),
  }}]:[{role:'user',content:text}];
  // A versioned handoff endpoint is required for queued turns. An old Agent
  // Pod must reject them without accidentally starting an unclaimed run.
  const response = await fetch(new URL(queued?'/api/chat/agent-turns/dispatch':'/api/agents/huox/stream', origin), {
    method:'POST',redirect:'error',signal,headers,
    body:JSON.stringify({...(queued && {runId:queued.runId}),messages,memory:{thread,resource:scope.userId}}),
  });
  if (!response.ok || !response.body || response.headers.get('content-type')?.split(';')[0] !== 'text/event-stream') {
    await response.body?.cancel();
    throw new DomainError(502, (queued?[400,401,403,409,422]:[400,401,403,404,422,429]).includes(response.status)
      ? 'CHAT_AGENT_REJECTED' : 'CHAT_OUTCOME_UNKNOWN');
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let pending = '', size = 0, hasText = false, finished = false;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      pending += value;
      for (let end = pending.indexOf('\n'); end >= 0; end = pending.indexOf('\n')) {
        const line = pending.slice(0, end).trimEnd();
        pending = pending.slice(end + 1);
        if (line.length > 2_000_000) throw new DomainError(502, 'CHAT_AGENT_FRAME_TOO_LARGE');
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trimStart();
        if (data === '[DONE]') {
          if (finished) return;
          throw new DomainError(502, 'CHAT_AGENT_INCOMPLETE');
        }
        const frame = JSON.parse(data);
        if (frame.type === 'text-delta') {
          const delta = frame.payload?.text;
          if (typeof delta !== 'string' || delta.includes('\0') || (size += delta.length) > 100_000)
            throw new DomainError(502, 'CHAT_AGENT_OUTPUT_INVALID');
          if (delta.trim()) hasText = true;
          if (delta) yield delta;
        } else if (frame.type === 'finish') {
          const reason=frame.payload?.stepResult?.reason;
          if(queued && reason==='abort')throw new DomainError(502,'CHAT_AGENT_CANCELLED');
          if (!hasText || reason !== 'stop' && !(queued && reason==='length')) throw new DomainError(502, 'CHAT_AGENT_INCOMPLETE');
          finished = true;
        } else if (['error','abort','tripwire'].includes(frame.type)) {
          throw new DomainError(502, queued&&frame.type==='abort'?'CHAT_AGENT_CANCELLED':'CHAT_AGENT_INCOMPLETE');
        }
      }
      if (pending.length > 2_000_000) throw new DomainError(502, 'CHAT_AGENT_FRAME_TOO_LARGE');
    }
    if (!finished) throw new DomainError(502, 'CHAT_OUTCOME_UNKNOWN');
  } finally { await reader.cancel().catch(() => undefined); }
}

/** Recovery reads native history for the exact original user message. It
 * never submits another generation when the dispatch was already claimed. */
export async function savedHuoxReply(origin:string,scope:Scope,thread:string,runId:string,signal?:AbortSignal) {
  const url=new URL('/api/memory/threads/'+encodeURIComponent(thread)+'/messages',origin);
  url.searchParams.set('agentId','huox');
  url.searchParams.set('perPage','100');
  // Use the same latest-page ordering as the App's history API. Mastra
  // returns the recalled messages in conversation order.
  url.searchParams.set('orderBy',JSON.stringify({field:'createdAt',direction:'DESC'}));
  const timeout=AbortSignal.timeout(5000);
  const response=await fetch(url,{headers:identityHeaders(scope),redirect:'error',
    signal:signal?AbortSignal.any([signal,timeout]):timeout});
  if(!response.ok){await response.body?.cancel();return undefined;}
  const payload=await response.json() as {messages?:Array<{id?:string;role?:string;content?:{
    metadata?:{huahuoFinishReason?:string};parts?:Array<{type?:string;text?:string}>};resourceId?:string;threadId?:string}>};
  let matches=false;
  for(const message of payload.messages??[]) {
    if(message.role==='user')matches=message.id===runId;
    if(!matches || message.role!=='assistant' || message.resourceId&&message.resourceId!==scope.userId
      || message.threadId&&message.threadId!==thread)continue;
    const reason=message.content?.metadata?.huahuoFinishReason;
    if(!reason)continue;
    const text=(message.content?.parts??[]).filter(part=>part.type==='text').map(part=>part.text??'').join('');
    return {reason,text};
  }
  return undefined;
}

/** Use HuoX's authorized history before taking DB locks. History itself calls back for asset states. */
export async function verifyHuoxReply(origin: string | undefined, scope: Scope, threadId: string, messageId: string) {
  if (!origin) throw new DomainError(503, 'CHAT_SOURCE_UNAVAILABLE');
  if (threadId === '.' || threadId === '..') throw new DomainError(400, 'CHAT_SOURCE_INVALID');
  try {
    const url = new URL('/api/memory/threads/' + encodeURIComponent(threadId) + '/messages', origin);
    url.searchParams.set('agentId', 'huox');
    url.searchParams.set('perPage', '1');
    url.searchParams.set('include', JSON.stringify([{ id: messageId, threadId }]));
    const response = await fetch(url, {headers:identityHeaders(scope),redirect:'error',signal:AbortSignal.timeout(5000)});
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 403 || response.status === 404) throw new DomainError(404, 'CHAT_REPLY_NOT_FOUND');
      throw new DomainError(503, 'CHAT_SOURCE_UNAVAILABLE');
    }
    const page = await response.json() as {messages?: unknown};
    if (!Array.isArray(page.messages)) throw new DomainError(503, 'CHAT_SOURCE_UNAVAILABLE');
    if (!page.messages.some(m => m?.id === messageId && m.role === 'assistant' && m.threadId === threadId
      && m.resourceId === scope.userId)) throw new DomainError(404, 'CHAT_REPLY_NOT_FOUND');
  } catch (error) {
    if (error instanceof DomainError) throw error;
    throw new DomainError(503, 'CHAT_SOURCE_UNAVAILABLE');
  }
}

// Absence is a domain response. A missing route, an expired credential or an
// interrupted DELETE leaves the receipt pending for another attempt.
function huoxThreadRequest(origin: string, scope: Scope, thread: string) {
  const url = new URL('/api/memory/threads/' + encodeURIComponent(thread), origin);
  url.searchParams.set('agentId', 'huox');
  const headers = traceHeaders({'x-huahuo-user-id':scope.userId,'x-huahuo-session-id':scope.sessionId,
    'x-huahuo-auth-method':scope.authMethod ?? 'bearer','x-trace-id':scope.traceId});
  return (method: string) => fetch(url, {method,headers,redirect:'error',signal:AbortSignal.timeout(5000)});
}

async function huoxThreadOwnership(origin: string, scope: Scope, thread: string) {
  const response = await huoxThreadRequest(origin, scope, thread)('GET');
  const body = await response.text();
  if (response.status === 403) return 'forbidden';
  if (response.status === 404 && body.trim() === 'Thread not found') return 'missing';
  const data = JSON.parse(body);
  if (response.status === 404 && (data?.message === 'Thread not found' || data?.error === 'Thread not found'
    || data?.error?.code === 'BRANCH_NOT_FOUND')) return 'missing';
  if (!response.ok || data.id !== thread) throw new Error('CHAT_THREAD_UNVERIFIED');
  return data.resourceId === scope.userId ? 'owned' : 'foreign';
}

export async function ownsHuoxThread(origin: string, scope: Scope, thread: string) {
  return await huoxThreadOwnership(origin,scope,thread) === 'owned';
}

export async function removeHuoxThread(origin: string, scope: Scope, thread: string) {
  const ownership = await huoxThreadOwnership(origin,scope,thread);
  if (ownership === 'missing') return;
  if (ownership !== 'owned') throw new Error('CHAT_THREAD_UNVERIFIED');
  const response = await huoxThreadRequest(origin, scope, thread)('DELETE');
  await response.body?.cancel();
  if (!response.ok && response.status !== 404) throw new Error('CHAT_THREAD_DELETE_FAILED');
  const remaining = await huoxThreadOwnership(origin,scope,thread);
  if (remaining === 'owned') throw new Error('CHAT_THREAD_STILL_EXISTS');
  if (remaining !== 'missing') throw new Error('CHAT_THREAD_UNVERIFIED');
}
