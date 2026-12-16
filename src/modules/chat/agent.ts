import { DomainError, type Scope } from '../identity/store.js';
import { traceHeaders } from '../../lib/trace.js';

// Mastra server 1.87 /agents/:agentId/stream emits SSE-wrapped fullStream chunks.
// Forward only user-visible text. Tool payloads and reasoning never leave this client.
export async function* streamHuox(origin: string, scope: Scope, thread: string, text: string, signal: AbortSignal) {
  const response = await fetch(new URL('/api/agents/huox/stream', origin), {
    method: 'POST', redirect: 'error', signal, headers: traceHeaders({
      'content-type': 'application/json', accept: 'text/event-stream',
      'x-huahuo-user-id': scope.userId, 'x-huahuo-session-id': scope.sessionId,
      'x-huahuo-auth-method': scope.authMethod ?? 'bearer', 'x-trace-id': scope.traceId,
    }),
    body: JSON.stringify({ messages: [{ role: 'user', content: text }], memory: { thread, resource: scope.userId } }),
  });
  if (!response.ok || !response.body || response.headers.get('content-type')?.split(';')[0] !== 'text/event-stream') {
    await response.body?.cancel();
    throw new DomainError(502, [400,401,403,404,422,429].includes(response.status) ? 'CHAT_AGENT_REJECTED' : 'CHAT_OUTCOME_UNKNOWN');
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
          if (!hasText || frame.payload?.stepResult?.reason !== 'stop') throw new DomainError(502, 'CHAT_AGENT_INCOMPLETE');
          finished = true;
        } else if (['error','abort','tripwire'].includes(frame.type)) {
          throw new DomainError(502, 'CHAT_AGENT_INCOMPLETE');
        }
      }
      if (pending.length > 2_000_000) throw new DomainError(502, 'CHAT_AGENT_FRAME_TOO_LARGE');
    }
    if (!finished) throw new DomainError(502, 'CHAT_OUTCOME_UNKNOWN');
  } finally { await reader.cancel().catch(() => undefined); }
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

export async function ownsHuoxThread(origin: string, scope: Scope, thread: string) {
  const response = await huoxThreadRequest(origin, scope, thread)('GET');
  const body = await response.text();
  if (response.status === 403 || (response.status === 404 && body.trim() === 'Thread not found')) return false;
  const data = JSON.parse(body);
  if (response.status === 404 && (data.message === 'Thread not found' || data.error === 'Thread not found')) return false;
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
