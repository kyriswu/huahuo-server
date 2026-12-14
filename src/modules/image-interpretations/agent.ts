import { readJsonResponse, ServiceHttpClient, ServiceHttpError } from '../../integrations/http-client.js';
import { DomainError } from '../../lib/domain-error.js';
import type { Scope } from '../identity/store.js';
const MaxOutputChars = 10_000;

export type ImageInterpretationInput = { prompt: string; imageUrl: string; mimeType: string };
const ImageInterpretationTimeoutMs = 90_000;

function imageInterpretationError(error: unknown): DomainError {
  if (error instanceof DomainError) return error;
  if (error instanceof Error && error.name === 'TimeoutError') return new DomainError(504, 'IMAGE_INTERPRETATION_TIMEOUT');
  if (error instanceof Error && error.name === 'AbortError') return new DomainError(409, 'IMAGE_INTERPRETATION_CANCELLED');
  if (error instanceof ServiceHttpError) return new DomainError(502, 'IMAGE_INTERPRETATION_RESPONSE_INVALID');
  return new DomainError(503, 'IMAGE_INTERPRETATION_UNAVAILABLE');
}

/** A synchronous submission is never automatically retried. */
export class ImageInterpretationAgent {
  constructor(private readonly origin: string | undefined,
    private readonly http = new ServiceHttpClient({ dependency: 'agent', operation: 'image-interpretation' })) {}

  async generate(input: ImageInterpretationInput, scope: Scope, signal?: AbortSignal) {
    if (!this.origin) throw new DomainError(503, 'IMAGE_INTERPRETATION_UNAVAILABLE');
    try {
      return await this.http.request(new URL('/internal/v1/image-interpretations', this.origin), {
        method: 'POST', signal,
        headers: { 'content-type': 'application/json', accept: 'application/json',
          'x-huahuo-user-id': scope.userId, 'x-huahuo-session-id': scope.sessionId,
          'x-huahuo-auth-method': scope.authMethod ?? 'bearer', 'x-trace-id': scope.traceId },
        body: JSON.stringify(input),
      }, { timeoutMs: ImageInterpretationTimeoutMs }, async response => {
        if (response.status === 504) throw new DomainError(504, 'IMAGE_INTERPRETATION_TIMEOUT');
        if (!response.ok) throw new DomainError(response.status === 503 ? 503 : 502, 'IMAGE_INTERPRETATION_FAILED');
        if (response.headers.get('content-type')?.split(';')[0]?.trim() !== 'application/json')
          throw new DomainError(502, 'IMAGE_INTERPRETATION_RESPONSE_INVALID');
        const result = await readJsonResponse(response, MaxOutputChars * 6 + 512);
        if (!result || typeof result !== 'object' || !('text' in result) || typeof result.text !== 'string'
          || !result.text.trim() || result.text.length > MaxOutputChars || result.text.includes('\u0000'))
          throw new DomainError(502, 'IMAGE_INTERPRETATION_RESPONSE_INVALID');
        return result.text.trim();
      });
    } catch (error) { throw imageInterpretationError(signal?.aborted ? signal.reason : error); }
  }
}
