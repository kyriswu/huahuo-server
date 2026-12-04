import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { AiTemplateAgentClient } from '../ai-templates/agent-client.js';
import { RunTimeoutMs } from '../ai-templates/runs.js';
import { afterCommit, DomainError, transaction, type Scope } from '../identity/store.js';
import type { Attempt } from '../tasks/execution.js';
import { finalizeTaskTx, lockOwnedAttemptTx } from '../tasks/lifecycle.js';
import { event, insightKind, type TaskRow } from '../tasks/model.js';
import { failInsightRun, InsightJobs } from './insight-jobs.js';
import type { ContentAssetService } from './service.js';

// The request's verified identity stays in API memory. A durable lease covers
// the bounded call and lets Scheduler distinguish interruption before/after dispatch.
export class InsightExecutor {
  private readonly active = new Set<Promise<void>>();
  constructor(private readonly pool: pg.Pool, private readonly agent: AiTemplateAgentClient,
    private readonly assets: ContentAssetService,
    private readonly report: (id: string, code: string) => void) {}

  async claim(tx: pg.PoolClient, scope: Scope, id: string) {
    const owner = randomUUID();
    const {rows: [task]} = await tx.query<TaskRow>(`UPDATE tasks SET state='running',
       attempt_no=attempt_no+1,version=version+1,lease_owner=$4,
       lease_until=clock_timestamp()+$5*interval '1 millisecond'
       WHERE id=$1 AND user_id=$2 AND kind=$3 AND state='queued' AND attempt_no<max_attempts
       RETURNING *`, [id, scope.userId, insightKind, owner, RunTimeoutMs + 60_000]);
    if (!task) throw new DomainError(409, 'TASK_STATE_CHANGED');
    await event(tx, id);
    afterCommit(tx, async () => {
      const work = this.execute(scope, {task, owner, version:task.version, attempt:task.attempt_no})
        .catch(() => this.report(id, 'INSIGHT_FINALIZATION_FAILED'))
        .finally(() => { this.active.delete(work); });
      this.active.add(work);
    });
  }

  async drain() { await Promise.allSettled(this.active); }

  private async execute(scope: Scope, attempt: Attempt) {
    const id = attempt.task.id;
    try {
      const result = await new InsightJobs(this.pool, this.agent, this.assets, scope).execute(attempt);
      await transaction(this.pool, async tx => {
        const task = await lockOwnedAttemptTx(tx, attempt);
        if (!task) return;
        await result.apply(tx);
        // The successful run itself is the result record for API-executed insights.
        await finalizeTaskTx(tx, task, {state:'succeeded', resultId:id});
      });
    } catch (error) {
      const failure = error as {code?: unknown; retryable?: boolean} | null;
      const code = typeof failure?.code === 'string' && /^[A-Z_]+$/.test(failure.code)
        ? failure.code : 'INSIGHT_EXECUTION_FAILED';
      this.report(id, code);
      await transaction(this.pool, async tx => {
        const task = await lockOwnedAttemptTx(tx, attempt);
        if (task) await failInsightRun(tx, task, code, failure?.retryable !== false);
      });
    }
  }
}
