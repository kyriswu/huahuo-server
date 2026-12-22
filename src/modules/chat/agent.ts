import { traceHeaders } from '../../lib/trace.js';
import { DomainError, type Scope } from '../identity/store.js';
import { ServiceHttpClient } from '../../integrations/http-client.js';

import { ChatExecution, type StoredStep } from './execution.js';

const http = new ServiceHttpClient({dependency:'agent',operation:'chat'});

// Mastra server 1.87 /agents/:agentId/stream emits SSE-wrapped fullStream chunks.
// Project native events into public steps before they reach storage.
export type HuoxContent = string | [{ type: 'text'; text: string }, { type: 'image'; image: string; mimeType: string }];

export function streamHuox(origin: string, scope: Scope, thread: string, content: HuoxContent,
  onDelta: (text: string) => Promise<void>, onStep: (step: StoredStep) => Promise<void>, signal?: AbortSignal) {
  return http.request(new URL('/api/agents/huox/stream', origin), {
    method: 'POST', signal, headers: {
      'content-type': 'application/json', accept: 'text/event-stream',
      'x-huahuo-user-id': scope.userId, 'x-huahuo-session-id': scope.sessionId,
      'x-huahuo-auth-method': scope.authMethod ?? 'bearer', 'x-trace-id': scope.traceId,
    },
    body: JSON.stringify({ messages: [{ role: 'user', content }], memory: { thread, resource: scope.userId } }),
  }, {timeoutMs:180_000}, response => readReply(response, onDelta, new ChatExecution(onStep)));
}

async function readReply(response: Response, onDelta: (text:string) => Promise<void>, execution: ChatExecution) {
  if (!response.ok || !response.body || response.headers.get('content-type')?.split(';')[0] !== 'text/event-stream') {
    throw new DomainError(502, [400,401,403,404,422,429].includes(response.status) ? 'CHAT_AGENT_REJECTED' : 'CHAT_OUTCOME_UNKNOWN');
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let pending = '', size = 0, hasText = false;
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
        if (data === '[DONE]') throw new DomainError(502, 'CHAT_AGENT_INCOMPLETE');
        const frame = JSON.parse(data);
        if (!execution.accepts(frame)) continue;
        if (frame.type === 'text-delta') {
          const delta = frame.payload?.text;
          if (typeof delta !== 'string' || delta.includes('\0') || (size += delta.length) > 100_000)
            throw new DomainError(502, 'CHAT_AGENT_OUTPUT_INVALID');
          if (delta.trim()) hasText = true;
          if (delta) await onDelta(delta);
        } else if (frame.type === 'finish') {
          if (!hasText || frame.payload?.stepResult?.reason !== 'stop') throw new DomainError(502, 'CHAT_AGENT_INCOMPLETE');
          await execution.close(true);
          return;
        } else if (['error','abort','tripwire'].includes(frame.type)) {
          throw new DomainError(502, 'CHAT_AGENT_INCOMPLETE');
        } else {
          await execution.observe(frame);
        }
      }
      if (pending.length > 2_000_000) throw new DomainError(502, 'CHAT_AGENT_FRAME_TOO_LARGE');
    }
    throw new DomainError(502, 'CHAT_OUTCOME_UNKNOWN');
  } catch (error) {
    await execution.close(false);
    throw error;
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function huoxHeaders(scope: Scope) {
  return traceHeaders({'x-huahuo-user-id':scope.userId,'x-huahuo-session-id':scope.sessionId,
    'x-huahuo-auth-method':scope.authMethod ?? 'bearer','x-trace-id':scope.traceId});
}

function huoxThreadRequest(origin: string, scope: Scope, thread: string) {
  const url = new URL('/api/memory/threads/' + encodeURIComponent(thread), origin);
  url.searchParams.set('agentId', 'huox');
  return (method: string) => fetch(url, {method,headers:huoxHeaders(scope),redirect:'error',signal:AbortSignal.timeout(5000)});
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
    const response = await fetch(url, {headers:huoxHeaders(scope),redirect:'error',signal:AbortSignal.timeout(5000)});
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
export async function ownsHuoxThread(origin: string, scope: Scope, thread: string) {
  const response = await huoxThreadRequest(origin, scope, thread)('GET');
  const body = await response.text();
  if (response.status === 403 || (response.status === 404 && body.trim() === 'Thread not found')) return false;
  const data = JSON.parse(body);
  if (response.status === 404 && (data?.message === 'Thread not found' || data?.error === 'Thread not found'
    || data?.error?.code === 'BRANCH_NOT_FOUND')) return false;
  if (!response.ok || data.id !== thread) throw new Error('CHAT_THREAD_UNVERIFIED');
  return data.resourceId === scope.userId;
}

export async function removeHuoxThread(origin: string, scope: Scope, thread: string) {
  if (!await ownsHuoxThread(origin, scope, thread)) return;
  const response = await huoxThreadRequest(origin, scope, thread)('DELETE');
  await response.body?.cancel();
  if (!response.ok && response.status !== 404) throw new Error('CHAT_THREAD_DELETE_FAILED');
  if (await ownsHuoxThread(origin, scope, thread)) throw new Error('CHAT_THREAD_STILL_EXISTS');
}
