import { JevError, parseResult, type Questions } from '../../lib/jev/contracts.js';
import { ServiceHttpClient, ServiceHttpError, readJsonResponse } from '../http-client.js';
import type { JevConfig } from '../../config/jev.js';

function retryAfter(value: string | null) {
  if (!value) return;
  const ms = /^\d+(\.\d+)?$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return Number.isSafeInteger(Math.ceil(ms) + Date.now()) ? Math.max(0, Math.ceil(ms)) : undefined;
}

// Only the Jev library calls this transport. Never forward caller headers or URLs.
export function typeSafeTransport(config: JevConfig, fetchImpl?: typeof fetch) {
  const http = new ServiceHttpClient({ dependency: 'typesafe', operation: 'system_one', fetchImpl });
  return async (body: string, questions: Questions, timeoutMs: number, signal: AbortSignal) => {
    try {
      return await http.request('https://api.typesafe.ai/v1/systemone', {
        method: 'POST', signal, body,
        headers: { authorization: 'Bearer ' + config.apiKey, 'content-type': 'application/json' },
      }, { timeoutMs }, async response => {
        const status = response.status;
        if (status === 429 || status === 529) {
          throw new JevError(status === 429 ? 'JEV_RATE_LIMITED' : 'JEV_OVERLOADED',
            retryAfter(response.headers.get('retry-after')));
        }
        if (status === 401 || status === 403) throw new JevError('JEV_PROVIDER_AUTH_FAILED');
        if (status === 413) throw new JevError('JEV_INPUT_TOO_LARGE');
        if (status === 400 || status === 422) throw new JevError('JEV_INPUT_INVALID');
        if (status !== 200) throw new JevError('JEV_PROVIDER_ERROR');
        let raw: unknown;
        try { raw = await readJsonResponse(response, 1024 * 1024); }
        catch (err) {
          // A stream failure before EOF leaves the remote execution uncertain.
          if (err instanceof ServiceHttpError) throw new JevError('JEV_RESPONSE_INVALID');
          throw err;
        }
        return parseResult(raw, questions, config.model);
      });
    } catch (error) {
      if (error instanceof JevError) throw error;
      if (signal.aborted) throw new JevError('JEV_CANCELLED');
      // Node fetch may surface the transport's timeout as an AbortError with a TimeoutError cause.
      if (error instanceof Error && (error.name === 'TimeoutError'
        || (error.name === 'AbortError' && error.cause instanceof Error && error.cause.name === 'TimeoutError')))
        throw new JevError('JEV_TIMEOUT');
      throw new JevError('JEV_NETWORK_ERROR');
    }
  };
}
