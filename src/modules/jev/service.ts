import type { FastifyBaseLogger } from 'fastify';
import type pg from 'pg';
import type { AppConfig } from '../../config/config.js';
import { createJevClient, JevError, type JevClient, type JevInput, type JevOptions, type Questions } from '../../lib/jev/index.js';
import { assertScope, DomainError, transaction, type Scope, type TransactionBudget } from '../identity/store.js';
import type { Attempt } from '../tasks/execution.js';
import { lockOwnedAttemptTx } from '../tasks/lifecycle.js';

export class JevService {
  constructor(private readonly pool: pg.Pool, private readonly client?: JevClient) {}

  get maxQuestions() { return this.client?.maxQuestions ?? 0; }

  evaluate<const Q extends Questions>(scope: Scope, input: JevInput<Q>, options?: JevOptions) {
    const identity = { ...scope };
    return this.run(input, options,
      budget => transaction(this.pool, tx => assertScope(tx, identity), budget));
  }

  evaluateTask<const Q extends Questions>(attempt: Attempt, input: JevInput<Q>, options?: JevOptions) {
    const { id, user_id, workspace_id } = attempt.task;
    const lease = { task: { id }, owner: attempt.owner, attempt: attempt.attempt, version: attempt.version };
    const signal = attempt.signal && options?.signal ? AbortSignal.any([attempt.signal, options.signal])
      : attempt.signal ?? options?.signal;
    return this.run(input, { ...options, signal }, async budget => {
      const row = await transaction(this.pool, tx => lockOwnedAttemptTx(tx, lease), budget);
      if (!row || row.cancel_requested_at || row.user_id !== user_id || row.workspace_id !== workspace_id)
        throw new DomainError(403, 'TASK_LEASE_LOST');
    });
  }

  // Trusted callers must have a deployment-verified workload authorized for Jev.
  evaluateService<const Q extends Questions>(service: string, input: JevInput<Q>, options?: JevOptions) {
    if (!service) throw new DomainError(403, 'FORBIDDEN');
    return this.run(input, options);
  }

  private async run<const Q extends Questions>(input: JevInput<Q>, options: JevOptions | undefined,
    authorize?: (budget?: TransactionBudget) => Promise<void>) {
    if (!this.client) {
      await authorize?.();
      throw new JevError('JEV_NOT_CONFIGURED');
    }
    return this.client.evaluate(input, { ...options, authorize });
  }
}

export function createConfiguredJevClient(config: AppConfig, logger: FastifyBaseLogger, fetchImpl?: typeof fetch) {
  if (!config.jev) return;
  return createJevClient(config.jev, {
    fetchImpl,
    observe: observation => {
      const data = { event: 'jev.evaluate', ...observation };
      if (observation.outcome === 'success') logger.info(data);
      else logger.warn(data);
    },
  });
}

export function createJevService(pool: pg.Pool, config: AppConfig,
  logger: FastifyBaseLogger, fetchImpl?: typeof fetch) {
  return new JevService(pool, createConfiguredJevClient(config, logger, fetchImpl));
}
