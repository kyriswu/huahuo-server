import { readJsonResponse, ServiceHttpError } from '../../integrations/http-client.js';
import { traceHeaders } from '../../lib/trace.js';
import { DomainError, type Scope } from '../identity/store.js';
import { MaxOutputChars } from './model.js';
import type { TemplateInput } from './asset-source.js';
import type { AssetTemplateImages } from './asset-images.js';

type AgentInput = TemplateInput & { stream: boolean };
type AgentEvent = { type: 'delta' | 'result'; text: string };
type AuthMethod = 'bearer' | 'cookie';
// For admitted template jobs only, after the executor verifies the lease, owner and source.
// The internal Agent protocol requires a UUID for correlation. Older tasks (and persisted
// insights) have no login metadata. The task UUID cannot authorize an interactive request.
export function templateTaskOrigin(task: {id:string; user_id:string | null; trace_id:string},
  origin?: Pick<Partial<Scope>, 'sessionId' | 'authMethod'>) {
  if (!task.user_id) throw new DomainError(409, 'AI_TEMPLATE_SOURCE_CHANGED');
  return {userId:task.user_id,traceId:task.trace_id,sessionId:origin?.sessionId || task.id,
    authMethod:origin?.authMethod === 'cookie' ? 'cookie' as const : 'bearer' as const};
}

const maxFrameBytes = MaxOutputChars * 6 + 512;

const badResponse = () => new DomainError(502, 'AI_TEMPLATE_AGENT_RESPONSE_INVALID');

function resultText(text: unknown, preserveWhitespace = false): string {
  if (typeof text !== 'string' || !text.trim() || text.length > MaxOutputChars || text.includes('\u0000')) {
    throw badResponse();
  }
  return preserveWhitespace ? text : text.trim();
}

function decode(bytes: Uint8Array): unknown {
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { throw badResponse(); }
}

async function* readFrames(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader();
  let buffer: Uint8Array<ArrayBufferLike> = new Uint8Array(0);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      let start = 0;
      for (let end = value.indexOf(10); end >= 0; end = value.indexOf(10, start)) {
        const line = Buffer.concat([buffer, value.subarray(start, end)]);
        if (line.length > maxFrameBytes) throw badResponse();
        if (line.length) yield decode(line);
        buffer = new Uint8Array(0);
        start = end + 1;
      }
      if (buffer.length + value.length - start > maxFrameBytes) throw badResponse();
      buffer = Buffer.concat([buffer, value.subarray(start)]);
    }
    if (buffer.length) yield decode(buffer);
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export class AiTemplateAgentClient {
  constructor(private readonly origin: string | undefined, private readonly request: typeof fetch = fetch,
    private readonly images?: AssetTemplateImages) {}

  get available() { return Boolean(this.origin); }

  async *execute(input: AgentInput, scope: Scope, method: AuthMethod, signal: AbortSignal,
    idempotencyKey?: string, options: { preserveWhitespace?: boolean } = {}): AsyncGenerator<AgentEvent> {
    if (!this.origin) throw new DomainError(503, 'AI_TEMPLATE_EXECUTOR_UNAVAILABLE');
    let prepared: Awaited<ReturnType<AssetTemplateImages['resolve']>> | undefined;
    if (input.content?.some(part => part.type !== 'text')) {
      if (!this.images) throw new DomainError(503, 'AI_TEMPLATE_IMAGE_PUBLIC_URL_UNAVAILABLE');
      prepared = await this.images.resolve(scope, input.content, signal);
    }
    try {
      signal.throwIfAborted();
      const response = await this.request(new URL('/internal/v1/ai-template-runs', this.origin), {
        method: 'POST', redirect: 'error', signal,
        headers: traceHeaders({
          'content-type': 'application/json',
          accept: input.stream ? 'application/x-ndjson' : 'application/json',
          'x-huahuo-user-id': scope.userId,
          'x-huahuo-session-id': scope.sessionId,
          'x-huahuo-auth-method': method,
          'x-trace-id': scope.traceId,
          ...(idempotencyKey ? { 'x-idempotency-key': idempotencyKey } : {}),
        }),
        body: JSON.stringify(prepared ? { prompt: input.prompt, stream: input.stream, content: prepared.content } : input),
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        // A task can retry an explicit rejection. A gateway or transport error
        // does not establish whether the Agent accepted the original request.
        const options = {cause: new Error('Template agent HTTP ' + response.status)};
        if (idempotencyKey && [400, 401, 403, 404, 422, 429].includes(response.status))
          throw new DomainError(502, 'AI_TEMPLATE_AGENT_REJECTED', false, options);
        throw new DomainError(response.status === 503 ? 503 : 502, 'AI_TEMPLATE_GENERATION_FAILED', false, options);
      }
      const expected = input.stream ? 'application/x-ndjson' : 'application/json';
      if (!response.body || response.headers.get('content-type')?.split(';')[0]?.trim() !== expected) {
        await response.body?.cancel().catch(() => undefined);
        throw badResponse();
      }
      if (!input.stream) {
        const result = await readJsonResponse(response, maxFrameBytes) as { text?: unknown } | null;
        yield { type: 'result', text: resultText(result?.text, options.preserveWhitespace) };
        return;
      }
      let outputLength = 0;
      for await (const frame of readFrames(response.body)) {
        if (!frame || typeof frame !== 'object') throw badResponse();
        const { type, text } = frame as { type?: unknown; text?: unknown };
        if (type === 'result') {
          yield { type: 'result', text: resultText(text, options.preserveWhitespace) };
          return;
        }
        if (type === 'error') throw new DomainError(502, 'AI_TEMPLATE_GENERATION_FAILED');
        if (type !== 'delta' || typeof text !== 'string') throw badResponse();
        outputLength += text.length;
        if (outputLength > MaxOutputChars || text.includes('\u0000')) throw badResponse();
        yield { type: 'delta', text };
      }
      throw badResponse();
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      if (error instanceof DomainError) throw error;
      if (error instanceof ServiceHttpError) throw badResponse();
      throw new DomainError(503, 'AI_TEMPLATE_EXECUTOR_UNAVAILABLE',false,{cause:error});
    } finally {
      await prepared?.release();
    }
  }
}
