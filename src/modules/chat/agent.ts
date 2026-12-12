import { DomainError, type Scope } from '../identity/store.js';
import { ServiceHttpClient } from '../../integrations/http-client.js';

const http = new ServiceHttpClient({dependency:'agent',operation:'chat'});

// Mastra server 1.87 /agents/:agentId/stream emits SSE-wrapped fullStream chunks.
// Forward only user-visible text. Tool payloads and reasoning never leave this client.
export function streamHuox(origin: string, scope: Scope, thread: string, text: string,
  onDelta: (text: string) => Promise<void>, signal?: AbortSignal) {
  return http.request(new URL('/api/agents/huox/stream', origin), {
    method: 'POST', signal, headers: {
      'content-type': 'application/json', accept: 'text/event-stream',
      'x-huahuo-user-id': scope.userId, 'x-huahuo-session-id': scope.sessionId,
      'x-huahuo-auth-method': scope.authMethod ?? 'bearer', 'x-trace-id': scope.traceId,
    },
    body: JSON.stringify({ messages: [{ role: 'user', content: text }], memory: { thread, resource: scope.userId } }),
  }, {timeoutMs:180_000}, response => readReply(response, onDelta));
}

async function readReply(response: Response, onDelta: (text:string) => Promise<void>) {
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
        if (frame.type === 'text-delta') {
          const delta = frame.payload?.text;
          if (typeof delta !== 'string' || delta.includes('\0') || (size += delta.length) > 100_000)
            throw new DomainError(502, 'CHAT_AGENT_OUTPUT_INVALID');
          if (delta.trim()) hasText = true;
          if (delta) await onDelta(delta);
        } else if (frame.type === 'finish') {
          if (!hasText || frame.payload?.stepResult?.reason !== 'stop') throw new DomainError(502, 'CHAT_AGENT_INCOMPLETE');
          return;
        } else if (['error','abort','tripwire'].includes(frame.type)) {
          throw new DomainError(502, 'CHAT_AGENT_INCOMPLETE');
        }
      }
      if (pending.length > 2_000_000) throw new DomainError(502, 'CHAT_AGENT_FRAME_TOO_LARGE');
    }
    throw new DomainError(502, 'CHAT_OUTCOME_UNKNOWN');
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
