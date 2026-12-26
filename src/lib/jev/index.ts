import type { JevConfig } from '../../config/jev.js';
import { jevTransport } from '../../integrations/jev/client.js';
import { waitForAbort } from '../work-gate.js';
import { JevError, prepare, type JevInput, type JevOptions, type JevResult, type Questions } from './contracts.js';

export { JevError };
export type { JevInput, JevOptions, JevResult, Questions };

export interface JevObservation {
  outcome: string;
  provider: 'typesafe' | 'jevmodel';
  model: string;
  durationMs: number;
  attempts: number;
  actual?: number;
  retryAfterMs?: number;
}
interface Budget { signal: AbortSignal; remainingMs(): number }
interface CallOptions extends JevOptions {
  authorize?: (budget: Budget) => Promise<void>;
}
export interface JevClient {
  readonly maxQuestions: number;
  evaluate<const Q extends Questions>(input: JevInput<Q>, options?: CallOptions): Promise<JevResult<Q>>;
}

export function createJevClient(config: JevConfig,
  options: { fetchImpl?: typeof fetch; observe?: (observation: JevObservation) => void } = {}): JevClient {
  const { send, maxQuestions } = jevTransport(config, options.fetchImpl);

  return {
    maxQuestions,
    async evaluate<const Q extends Questions>(input: JevInput<Q>, opts: CallOptions = {}) {
      const timeout = Math.min(config.timeoutMs, opts.timeoutMs ?? config.timeoutMs);
      if (!Number.isSafeInteger(timeout) || timeout < 1) throw new JevError('JEV_INPUT_INVALID');
      const started = performance.now(), deadline = started + timeout;
      const timer = AbortSignal.timeout(timeout);
      const signal = opts.signal ? AbortSignal.any([opts.signal, timer]) : timer;
      const budget = { signal, remainingMs: () => Math.floor(deadline - performance.now()) };
      let attempts = 0;
      const report = (outcome: string, fields?: Partial<JevObservation>) => {
        try {
          options.observe?.({ provider: config.provider ?? 'typesafe', model: config.model, outcome,
            durationMs: performance.now() - started, attempts, ...fields });
        } catch { /* Telemetry cannot change the result. */ }
      };

      try {
        signal.throwIfAborted();
        const { body, questions } = prepare(input, config.model);
        if (Object.keys(questions).length > maxQuestions) throw new JevError('JEV_INPUT_INVALID');
        if (opts.authorize) await waitForAbort(opts.authorize(budget), signal);
        signal.throwIfAborted();
        const remaining = budget.remainingMs();
        if (remaining < 1) throw new JevError('JEV_TIMEOUT');

        attempts = 1;
        // Scheduling and retry decisions belong to the caller.
        const result = await waitForAbort(send(body, questions, remaining, signal), signal);
        report('success', { actual: result.usage.inputTokens + result.usage.outputTokens });
        return result as JevResult<Q>;
      } catch (error) {
        const failure = opts.signal?.aborted ? new JevError('JEV_CANCELLED')
          : timer.aborted ? new JevError('JEV_TIMEOUT') : error;
        if (failure instanceof JevError) report(failure.code, { retryAfterMs: failure.retryAfterMs });
        else report('failed');
        throw failure;
      }
    },
  };
}
