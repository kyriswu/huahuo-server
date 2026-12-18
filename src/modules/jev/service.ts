import type { FastifyBaseLogger } from 'fastify';
import type pg from 'pg';
import type { AppConfig } from '../../config/config.js';
import type { Dependencies } from '../../plugins/dependencies.js';
import { createJevClient, JevError, type JevClient, type JevInput, type JevOptions, type Questions } from '../../lib/jev/index.js';
import { assertScope, DomainError, transaction, type Scope } from '../identity/store.js';
import type { Attempt } from '../tasks/execution.js';
import { lockOwnedAttemptTx } from '../tasks/lifecycle.js';

export class JevService {
  constructor(private readonly pool: pg.Pool, private readonly client?: JevClient) {}

  async evaluate<const Q extends Questions>(scope: Scope, input: JevInput<Q>, options?: JevOptions) {
    await transaction(this.pool, tx => assertScope(tx, scope));
    return this.run(input, options, 'user:' + scope.userId);
  }

  async evaluateTask<const Q extends Questions>(attempt: Attempt, input: JevInput<Q>, options?: JevOptions) {
    const row = await transaction(this.pool, tx => lockOwnedAttemptTx(tx, attempt));
    if (!row || row.user_id !== attempt.task.user_id || row.workspace_id !== attempt.task.workspace_id)
      throw new DomainError(403, 'TASK_LEASE_LOST');
    const signal = attempt.signal && options?.signal ? AbortSignal.any([attempt.signal, options.signal])
      : attempt.signal ?? options?.signal;
    return this.run(input, { ...options, signal }, row.user_id ? 'user:' + row.user_id : 'worker');
  }

  // Only the dedicated internal route's deployment-supplied workload verifier supplies this identity.
  evaluateService<const Q extends Questions>(service: string, input: JevInput<Q>, options?: JevOptions) {
    if (!service) throw new DomainError(403, 'FORBIDDEN');
    return this.run(input, options, 'service:' + service);
  }

  private run<const Q extends Questions>(input: JevInput<Q>, options: JevOptions | undefined, principal: string) {
    if (!this.client) throw new JevError('JEV_NOT_CONFIGURED');
    return this.client.evaluate(input, { ...options, principal });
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
