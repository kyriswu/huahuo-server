import type { FastifyBaseLogger } from 'fastify';
import type pg from 'pg';
import type { AppConfig } from '../../config/config.js';
import type { Dependencies } from '../../plugins/dependencies.js';
import { createJevClient, JevError, type JevClient, type JevInput, type JevOptions, type Questions } from '../../lib/jev/index.js';
import { assertScope, DomainError, transaction, type Scope, type TransactionBudget } from '../identity/store.js';
import type { Attempt } from '../tasks/execution.js';
import { lockOwnedAttemptTx } from '../tasks/lifecycle.js';

export class JevService {
  constructor(private readonly pool: pg.Pool, private readonly client?: JevClient) {}

  evaluate<const Q extends Questions>(scope: Scope, input: JevInput<Q>, options?: JevOptions) {
    const identity = { ...scope };
    return this.run(input, options, 'user:' + identity.userId,
      budget => transaction(this.pool, tx => assertScope(tx, identity), budget));
  }

  evaluateTask<const Q extends Questions>(attempt: Attempt, input: JevInput<Q>, options?: JevOptions) {
    const { id, user_id, workspace_id } = attempt.task;
    const lease = { task: { id }, owner: attempt.owner, attempt: attempt.attempt, version: attempt.version };
    const signal = attempt.signal && options?.signal ? AbortSignal.any([attempt.signal, options.signal])
      : attempt.signal ?? options?.signal;
    return this.run(input, { ...options, signal }, user_id ? 'user:' + user_id : 'worker', async budget => {
      const row = await transaction(this.pool, tx => lockOwnedAttemptTx(tx, lease), budget);
      if (!row || row.cancel_requested_at || row.user_id !== user_id || row.workspace_id !== workspace_id)
        throw new DomainError(403, 'TASK_LEASE_LOST');
    });
  }

  // Only the dedicated internal route's deployment-supplied workload verifier supplies this identity.
  evaluateService<const Q extends Questions>(service: string, input: JevInput<Q>, options?: JevOptions) {
    if (!service) throw new DomainError(403, 'FORBIDDEN');
    return this.run(input, options, 'service:' + service);
  }

  private async run<const Q extends Questions>(input: JevInput<Q>, options: JevOptions | undefined,
    principal: string, authorize?: (budget?: TransactionBudget) => Promise<void>) {
    if (!this.client) {
      await authorize?.();
      throw new JevError('JEV_NOT_CONFIGURED');
    }
    return this.client.evaluate(input, { ...options, principal, authorize });
  }
}

export function createJevService(pool: pg.Pool, config: AppConfig, deps: Dependencies,
  logger: FastifyBaseLogger, fetchImpl?: typeof fetch) {
  if (!config.jev) return new JevService(pool);
  if (!deps.coordination) throw new JevError('JEV_LIMITER_UNAVAILABLE');
  const client = createJevClient(config.jev, deps.coordination, {
    fetchImpl,
    observe: observation => {
      const data = { event: 'jev.evaluate', ...observation };
      if (observation.outcome === 'success' && observation.actual! <= observation.reserved!) logger.info(data);
      else logger.warn(data);
    },
  });
  return new JevService(pool, client);
}
