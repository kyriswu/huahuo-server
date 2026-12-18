import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { JevConfig } from '../../config/jev.js';
import { typeSafeTransport } from '../../integrations/jev/client.js';
import { WorkGate, WorkQueueFullError, waitForAbort } from '../work-gate.js';
import { JevError, prepare, type JevInput, type JevOptions, type JevResult, type Questions } from './contracts.js';
import { RedisLimiter, type Coordination } from './redis-limiter.js';

export { JevError };
export type { JevInput, JevOptions, JevResult, Questions };

export interface JevObservation {
  outcome: string;
  model: string;
  durationMs: number;
  attempts: number;
  waitMs: number;
  reserved?: number;
  actual?: number;
  requests?: number;
  tokens?: number;
  active?: number;
  cooldownMs?: number;
}
export interface JevClient {
  evaluate<const Q extends Questions>(input: JevInput<Q>, options?: JevOptions & { principal?: string }): Promise<JevResult<Q>>;
}

export function createJevClient(config: JevConfig, redis: Coordination,
  options: { fetchImpl?: typeof fetch; observe?: (observation: JevObservation) => void } = {}): JevClient {
  const limiter = new RedisLimiter(redis, config);
  const gate = new WorkGate(config.concurrency, config.maxQueued);
  const send = typeSafeTransport(config, options.fetchImpl);

  return {
    async evaluate<const Q extends Questions>(input: JevInput<Q>, opts: JevOptions & { principal?: string } = {}) {
      const timeout = Math.min(config.timeoutMs, opts.timeoutMs ?? config.timeoutMs);
      if (!Number.isSafeInteger(timeout) || timeout < 1) throw new JevError('JEV_INPUT_INVALID');
      const started = performance.now(), deadline = started + timeout;
      const timer = AbortSignal.timeout(timeout);
      const signal = opts.signal ? AbortSignal.any([opts.signal, timer]) : timer;
      const remaining = () => Math.floor(deadline - performance.now());
      const stats = { attempts: 0, waitMs: 0 };
      const report = (outcome: string, fields?: Partial<JevObservation>) => {
        try {
          options.observe?.({ model: config.model, outcome, durationMs: performance.now() - started, ...stats, ...fields });
        } catch { /* Observability cannot affect admission. */ }
      };
      let sending = false;
      try {
        signal.throwIfAborted();
        const { body, questions, tokens } = prepare(input, config.model);
        return await gate.run(async () => {
          let lastRejection: JevError | undefined;
          let waitingSince = started;
          for (;;) {
            signal.throwIfAborted();
            if (remaining() < 1) throw lastRejection ?? new JevError('JEV_QUEUE_BUSY');
            const id = randomUUID(), requestedAt = performance.now();
            const permit = await waitForAbort(limiter.take(id, tokens, opts.principal), signal);
            if (permit.waitMs) {
              const wait = permit.waitMs + Math.floor(Math.random() * 10);
              if (wait >= remaining()) throw lastRejection ?? new JevError('JEV_QUEUE_BUSY');
              await sleep(wait, undefined, { signal });
              continue;
            }
            // No intervening await between the final deadline check and dispatch.
            const budget = remaining();
            if (budget < 1 || signal.aborted) {
              await limiter.finish(id, permit.cost);
              throw lastRejection ?? new JevError('JEV_QUEUE_BUSY');
            }
            // Delayed Redis replies must not turn old reservations into a burst of sends.
            if (performance.now() - requestedAt > 100) {
              await limiter.finish(id, permit.cost);
              throw new JevError('JEV_LIMITER_UNAVAILABLE');
            }
            stats.waitMs += performance.now() - waitingSince;
            stats.attempts++;
            sending = true;
            const { cost: reserved, requests, active, tokens: rollingTokens } = permit;
            const usage = { reserved, requests, active, tokens: rollingTokens };
            let result: JevResult;
            try {
              result = await send(body, questions, budget, signal);
            } catch (error) {
              if (!(error instanceof JevError) || ['JEV_CANCELLED', 'JEV_TIMEOUT', 'JEV_NETWORK_ERROR'].includes(error.code))
                throw error; // Outcome unknown. The lease expires after the deadline plus a guard.
              sending = false;
              const status = error.code === 'JEV_RATE_LIMITED' ? 429 : error.code === 'JEV_OVERLOADED' ? 529 : 0;
              const settled = await limiter.finish(id, reserved, status ? { status, retryAfterMs: error.retryAfterMs } : undefined);
              if (!status) throw error;
              report('upstream_' + status, { ...usage, cooldownMs: settled.waitMs });
              if (stats.attempts >= 2 || settled.waitMs >= remaining()) throw error;
              lastRejection = error;
              waitingSince = performance.now();
              continue; // Redis enforces the shared cooldown, including this attempt.
            }
            sending = false;
            const actual = result.usage.inputTokens + result.usage.outputTokens;
            // A completed, potentially billed answer must not be replayed if settlement fails.
            try { await limiter.finish(id, reserved, { status: 200, actual, base: tokens }); }
            catch { report('settlement_failed', usage); }
            report('success', { ...usage, actual });
            return result as JevResult<Q>;
          }
        }, signal);
      } catch (err) {
        const failure = opts.signal?.aborted ? new JevError('JEV_CANCELLED')
          : timer.aborted ? new JevError(sending ? 'JEV_TIMEOUT' : 'JEV_QUEUE_BUSY')
          : err instanceof WorkQueueFullError ? new JevError('JEV_QUEUE_BUSY') : err;
        report(failure instanceof JevError ? failure.code : 'failed');
        throw failure;
      }
    },
  };
}
