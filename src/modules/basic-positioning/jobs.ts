import type pg from 'pg';
import { AiTemplateAgentClient } from '../ai-templates/agent-client.js';
import { RunTimeoutMs } from '../ai-templates/runs.js';
import { DomainError, lock, transaction } from '../identity/store.js';
import type { TaskFailure } from '../tasks/execution.js';
import type { TaskRow } from '../tasks/model.js';
import type { Attempt, TaskEngine } from '../tasks/engine.js';
import { lockOwnedAttemptTx } from '../tasks/lifecycle.js';
import { hash } from '../tasks/model.js';
import type { Snapshot } from './questionnaire.js';
import { parseResult, schemaVersion } from './result.js';

type Input = {
  id: string; answers_snapshot: Snapshot; prompt: string; provider_started_at: Date | null;
  session_id: string; auth_method: 'bearer' | 'cookie'; session_valid: boolean;
};

export class PositioningJobs {
  constructor(private readonly pool: pg.Pool, private readonly agent: AiTemplateAgentClient) {}

  private prepare(attempt: Attempt) {
    return transaction(this.pool, async tx => {
      const task = await lockOwnedAttemptTx(tx, attempt);
      if (!task) return null;
      const { rows: [row] } = await tx.query<Input>(
        `SELECT a.id,a.answers_snapshot,a.provider_started_at,v.catalog #>> '{items,0,prompt}' AS prompt,
           i.body::jsonb->>'sessionId' AS session_id,i.body::jsonb->>'authMethod' AS auth_method,
           EXISTS (SELECT 1 FROM user_sessions s JOIN users u ON u.id=s.user_id
             WHERE s.id=(i.body::jsonb->>'sessionId')::uuid AND s.user_id=a.user_id AND s.revoked_at IS NULL
               AND s.expires_at>clock_timestamp() AND s.access_expires_at>clock_timestamp()
               AND u.status='active' AND u.deleted_at IS NULL) AS session_valid
         FROM basic_positioning_analyses a JOIN task_inputs i ON i.id=$1 AND i.user_id=a.user_id
           AND i.body::jsonb->>'analysisId'=a.id::text
         JOIN ai_template_versions v ON v.scene_key='basic_positioning' AND v.revision=a.prompt_version::integer
         WHERE a.user_id=$2 AND a.task_id=$3 AND a.result_schema_version=$4 AND a.completed_at IS NULL
         FOR UPDATE OF a`, [task.input_id, task.user_id, task.id, schemaVersion]);
      if (!row?.prompt?.trim()) return { error: 'POSITIONING_INPUT_INVALID' };
      if (row.provider_started_at) return { error: 'POSITIONING_OUTCOME_UNKNOWN' };
      if (!row.session_valid) return { error: 'AUTH_SESSION_EXPIRED' };
      if (!this.agent.available) return { error: 'AI_TEMPLATE_EXECUTOR_UNAVAILABLE' };
      // Commit intent before crossing the network. A redelivery must not repeat an uncertain call.
      if (!await lockOwnedAttemptTx(tx, attempt)) return null;
      await tx.query('UPDATE basic_positioning_analyses SET provider_started_at=clock_timestamp() WHERE id=$1', [row.id]);
      return { row };
    });
  }

  async execute(a: Attempt, engine: Pick<TaskEngine, 'finish' | 'fail'>) {
    const prepared = await this.prepare(a);
    if (!prepared) return false;
    if (prepared.error) return engine.fail(a, prepared.error, false);
    const row = prepared.row!;
    const scope = { userId: a.task.user_id!, sessionId: row.session_id, traceId: a.task.trace_id, authMethod: row.auth_method };
    const timeout = AbortSignal.timeout(RunTimeoutMs);
    const signal = a.signal ? AbortSignal.any([a.signal, timeout]) : timeout;
    let raw = '';
    try {
      const input = { prompt: row.prompt, text: JSON.stringify(row.answers_snapshot), stream: false };
      for await (const frame of this.agent.execute(input, scope, row.auth_method, signal,
        'positioning:' + a.task.input_id, { preserveWhitespace: true })) {
        if (frame.type === 'result') raw = frame.text;
      }
    } catch (error) {
      if (error instanceof DomainError && error.code === 'AI_TEMPLATE_AGENT_REJECTED')
        return engine.fail(a, 'POSITIONING_AGENT_REJECTED', false);
      if (error instanceof DomainError && error.code === 'AI_TEMPLATE_AGENT_RESPONSE_INVALID')
        return engine.fail(a, 'POSITIONING_RESULT_INVALID', false);
      return engine.fail(a, 'POSITIONING_OUTCOME_UNKNOWN', false);
    }
    const result = parseResult(raw, row.answers_snapshot);
    if (!result) return engine.fail(a, 'POSITIONING_RESULT_INVALID', false);
    const serialized = JSON.stringify(result);
    return engine.finish(a, hash(serialized), Buffer.byteLength(serialized), async tx => {
      const account = await tx.query("SELECT id FROM users WHERE id=$1 AND status='active' AND deleted_at IS NULL FOR SHARE", [scope.userId]);
      if (!account.rowCount) throw new DomainError(409, 'POSITIONING_ACCOUNT_UNAVAILABLE');
      // Serialize activation with submissions, including the first submission from a second device.
      await lock(tx, 'basic-positioning:' + scope.userId);
      const saved = await tx.query(`UPDATE basic_positioning_analyses SET result=$4,completed_at=clock_timestamp()
        WHERE id=$1 AND user_id=$2 AND task_id=$3 AND completed_at IS NULL`, [row.id, scope.userId, a.task.id, serialized]);
      if (saved.rowCount !== 1) throw new DomainError(409, 'POSITIONING_ANALYSIS_CHANGED');
      const latest = await tx.query<{ id: string }>(`SELECT id FROM basic_positioning_analyses
        WHERE user_id=$1 ORDER BY version DESC LIMIT 1`, [scope.userId]);
      if (latest.rows[0]?.id !== row.id) return;
      // Transition only: the previous API must see the same activation until it drains.
      await tx.query('UPDATE basic_positioning_analyses SET is_active=false WHERE user_id=$1 AND is_active', [scope.userId]);
      await tx.query('UPDATE basic_positioning_analyses SET is_active=true WHERE user_id=$1 AND id=$2', [scope.userId, row.id]);
      // Keep bigint versions and the exact completion timestamp in PostgreSQL.
      const { markdown, ...profile } = result;
      const published = await tx.query(`
        INSERT INTO user_digital_twins AS twin
          (user_id, basic_positioning_source_analysis_id, basic_positioning_version,
           basic_positioning_result_schema_version, basic_positioning_updated_at,
           basic_positioning_markdown, basic_positioning_profile)
        SELECT user_id, id, version, result_schema_version, completed_at, $3, $4
        FROM basic_positioning_analyses WHERE id=$1 AND user_id=$2
        ON CONFLICT (user_id) DO UPDATE SET
          basic_positioning_source_analysis_id=EXCLUDED.basic_positioning_source_analysis_id,
          basic_positioning_version=EXCLUDED.basic_positioning_version,
          basic_positioning_result_schema_version=EXCLUDED.basic_positioning_result_schema_version,
          basic_positioning_updated_at=EXCLUDED.basic_positioning_updated_at,
          basic_positioning_markdown=$3,
          basic_positioning_profile=$4
        WHERE twin.basic_positioning_version < EXCLUDED.basic_positioning_version`,
        [row.id, scope.userId, markdown ?? null, profile]);
      if (published.rowCount !== 1) throw new DomainError(409, 'POSITIONING_ANALYSIS_CHANGED');
    });
  }
}

// Definitive failures permit an explicit new request. Never automatically regenerate paid output.
export async function allowPositioningRetry(tx: pg.PoolClient, taskId: string, code: string) {
  if (code === 'AUTH_SESSION_EXPIRED' || code === 'AI_TEMPLATE_EXECUTOR_UNAVAILABLE') return true;
  if (code !== 'POSITIONING_AGENT_REJECTED' && code !== 'POSITIONING_RESULT_INVALID') return false;
  const cleared = await tx.query(`UPDATE basic_positioning_analyses SET provider_started_at=NULL
    WHERE task_id=$1 AND completed_at IS NULL`, [taskId]);
  return cleared.rowCount === 1;
}

export async function applyPositioningFailure(tx: pg.PoolClient, task: TaskRow, failure: TaskFailure) {
  if (failure.state === 'failed' && await allowPositioningRetry(tx, task.id, failure.code)) failure.retryable = true;
}
