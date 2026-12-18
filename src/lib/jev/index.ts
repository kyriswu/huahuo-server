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
interface Budget { signal: AbortSignal; remainingMs(): number }
interface CallOptions extends JevOptions {
  principal?: string;
  authorize?: (budget: Budget) => Promise<void>;
}
export interface JevClient {
  evaluate<const Q extends Questions>(input: JevInput<Q>, options?: CallOptions): Promise<JevResult<Q>>;
}

// The caller owns a lease only after a confirmed grant. An aborted wait cannot cancel Redis.
async function acquire(limiter: RedisLimiter, tokens: number, principal: string | undefined,
  { signal, remainingMs }: Budget, deadlineError: JevError, onCleanupFailure: () => void) {
  let waited = false;
  for (;;) {
    signal.throwIfAborted();
    if (remainingMs() < 1) throw deadlineError;
    const requestedAt = performance.now();
    const pending = limiter.take(randomUUID(), tokens, principal);
    const permit = await waitForAbort(pending, signal).catch(error => {
      if (signal.aborted) void pending.then(async late => {
        if (late.kind === 'granted') await limiter.finish(late.id, late.cost);
      }).catch(onCleanupFailure);
      throw error;
    });
    if (permit.kind === 'granted') return { ...permit, requestedAt, waited };
    const wait = permit.waitMs + Math.floor(Math.random() * 10);
    if (wait >= remainingMs()) throw deadlineError;
    await sleep(wait, undefined, { signal });
    waited = true;
  }
}

export function createJevClient(config: JevConfig, redis: Coordination,
  options: { fetchImpl?: typeof fetch; observe?: (observation: JevObservation) => void } = {}): JevClient {
  const limiter = new RedisLimiter(redis, config);
  const gate = new WorkGate(config.concurrency, config.maxQueued);
  const send = typeSafeTransport(config, options.fetchImpl);

  return {
    async evaluate<const Q extends Questions>(input: JevInput<Q>, opts: CallOptions = {}) {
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
      const { principal, authorize } = opts;
      const budget = { signal, remainingMs: remaining };
      const checkAuthority = () => authorize && waitForAbort(authorize(budget), signal);
      let deadlineError = new JevError('JEV_QUEUE_BUSY');
      try {
        signal.throwIfAborted();
        const { body, questions, tokens } = prepare(input, config.model);
        return await gate.run(async () => {
          // Local queueing precedes authorization. No database lock spans a rate wait or HTTP call.
          await checkAuthority();
          let waitingSince = started;
          for (;;) {
            const permit = await acquire(limiter, tokens, principal, budget, deadlineError, () => report('settlement_failed'));
            const { id, cost: reserved, requests, active, tokens: rollingTokens } = permit;
            const usage = { reserved, requests, active, tokens: rollingTokens };
            const settle = (outcome?: Parameters<RedisLimiter['finish']>[2]) =>
              waitForAbort(limiter.finish(id, reserved, outcome), signal);
            const settlementFailed = () => report('settlement_failed', usage);
            // Only pre-dispatch failures may return an unused lease. Never refund the rate.
            try {
              if (permit.waited || stats.attempts > 0) await checkAuthority();
              signal.throwIfAborted();
              if (remaining() < 1) throw deadlineError;
              if (performance.now() - permit.requestedAt > 100) throw new JevError('JEV_LIMITER_UNAVAILABLE');
            } catch (error) {
              await settle().catch(settlementFailed);
              throw error;
            }
            stats.waitMs += performance.now() - waitingSince;
            stats.attempts++;
            deadlineError = new JevError('JEV_TIMEOUT');
            // An exception here means unknown execution. Keep the lease until expiry, never replay.
            const outcome = await waitForAbort(send(body, questions, Math.max(1, remaining()), signal), signal);
            if (outcome.kind === 'success') {
              const { result } = outcome;
              const actual = result.usage.inputTokens + result.usage.outputTokens;
              // Settlement has no authority to revoke a completed, potentially billed answer.
              await settle({ status: 200, actual, base: tokens }).catch(settlementFailed);
              report('success', { ...usage, actual });
              return result as JevResult<Q>;
            }
            const { error } = outcome;
            deadlineError = error;
            if (outcome.kind === 'rejected') {
              await settle().catch(settlementFailed);
              throw error;
            }
            const settled = await settle({ status: outcome.status, retryAfterMs: error.retryAfterMs });
            report('upstream_' + outcome.status, { ...usage, cooldownMs: settled.waitMs });
            if (stats.attempts >= 2 || settled.waitMs >= remaining()) throw error;
            waitingSince = performance.now();
          }
        }, signal);
      } catch (err) {
        const failure = opts.signal?.aborted ? new JevError('JEV_CANCELLED')
          : timer.aborted ? deadlineError
          : err instanceof WorkQueueFullError ? new JevError('JEV_QUEUE_BUSY') : err;
        report(failure instanceof JevError ? failure.code : 'failed');
        throw failure;
      }
    },
  };
}
