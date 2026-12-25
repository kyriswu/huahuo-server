import type pg from 'pg';
import { templateTaskOrigin, type AiTemplateAgentClient } from '../ai-templates/agent-client.js';
import { isTemplateImageFailure, templateSourceErrorStatus } from '../ai-templates/source-errors.js';
import { readPublished } from '../ai-templates/catalog.js';
import { MaxOutputChars, MaxRenderedPromptChars, visibleTemplates } from '../ai-templates/model.js';
import { renderPrompt } from '../ai-templates/prompt-variables.js';
import { RunTimeoutMs } from '../ai-templates/runs.js';
import { DomainError, transaction } from '../identity/store.js';
import type { Attempt } from '../tasks/execution.js';
import { lockOwnedAttemptTx } from '../tasks/lifecycle.js';
import { hash, insightKind, type TaskRow } from '../tasks/model.js';
import { finalizeUnsuccessfulTaskTx } from '../tasks/reservations.js';
import { checkInsightInput, insightOutcomeUnknown as unknown, readInsightInput } from './insight.js';
import { publishAssetTaskChange } from './notifications.js';
import type { ContentAssetService } from './service.js';

const scene = 'content_asset_insight';

class InsightError extends Error {
  constructor(readonly code: string, readonly retryable = false, options?: ErrorOptions) { super(code, options); }
}

function executionError(error: unknown) {
  return error instanceof DomainError
    ? new InsightError(error.code, error.statusCode >= 500, {cause:error}) : error;
}

export class InsightJobs {
  constructor(private readonly pool: pg.Pool, private readonly agent: AiTemplateAgentClient,
    private readonly assets: ContentAssetService) {}

  private async prepare(tx: pg.PoolClient, attempt: Attempt) {
    const task = await lockOwnedAttemptTx(tx, attempt);
    if (!task || task.cancel_requested_at) throw new InsightError('TASK_LEASE_LOST');
    if (!task.user_id || task.kind !== insightKind || task.input_id !== task.id)
      throw new InsightError('INSIGHT_INPUT_UNAVAILABLE');
    const input = await readInsightInput(tx, task.user_id, task.id);
    if (task.external_reference !== 'insight:' + input.assetId) throw new InsightError('INSIGHT_INPUT_INVALID');
    const { rows: [previous] } = await tx.query<{ state: string; error_code: string | null; request_hash: string; template_version: number }>(
      `SELECT state,error_code,request_hash,template_version FROM ai_template_runs
       WHERE id=$1 AND scene_key=$2 AND user_id=$3 AND content_asset_id=$4 AND source_revision=$5`,
      [task.id, scene, task.user_id, input.assetId, input.sourceRevision]);
    if (previous && (previous.state !== 'failed' || (!isTemplateImageFailure(previous.error_code) &&
      previous.error_code !== 'INSIGHT_PROVIDER_REJECTED' && previous.error_code !== unknown)))
      throw new InsightError(unknown);
    const content = await checkInsightInput(tx, task.user_id, input,this.assets.config);
    const publication = await readPublished(tx, scene);
    if (previous && previous.template_version !== publication.revision)
      throw new InsightError('AI_TEMPLATE_SOURCE_CHANGED');
    const template = visibleTemplates(publication.catalog).find(item => item.itemKey === 'deep_insight');
    if (!template) throw new InsightError('AI_TEMPLATE_UNAVAILABLE', true);
    const prompt = renderPrompt(scene, template, input.title, {}, MaxRenderedPromptChars);
    if (!prompt) throw new InsightError('AI_TEMPLATE_PROMPT_INVALID', true);
    const payload = { prompt, ...content };
    const digest = hash(JSON.stringify(payload));
    // Waiting on an asset edit can outlive the worker lease.
    if (!await lockOwnedAttemptTx(tx, attempt)) throw new InsightError('TASK_LEASE_LOST');
    // Persist the remote intent before dispatch. Explicit retry must reproduce the exact payload.
    if (previous) {
      if (previous.request_hash !== digest) throw new InsightError('AI_TEMPLATE_SOURCE_CHANGED');
      await tx.query(`UPDATE ai_template_runs SET state='running',error_code=NULL,error_status=NULL,
        finished_at=NULL,deadline_at=clock_timestamp()+interval '1 day' WHERE id=$1`, [task.id]);
    } else {
      await tx.query(`INSERT INTO ai_template_runs(id,user_id,scene_key,item_key,template_version,content_asset_id,
        source_revision,idempotency_key,request_hash,trace_id,deadline_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,clock_timestamp()+interval '1 day')`,
      [task.id, task.user_id, scene, template.itemKey, publication.revision, input.assetId,
        input.sourceRevision, 'insight:' + task.id, digest, task.trace_id]);
    }
    return { scope:templateTaskOrigin(task), input, payload };
  }

  async execute(attempt: Attempt) {
    attempt.diagnosticStage='insight_prepare';
    if (!this.agent.available) throw new InsightError('AI_TEMPLATE_EXECUTOR_UNAVAILABLE', true);
    const { scope, input, payload } = await transaction(this.pool, tx => this.prepare(tx, attempt))
      .catch(error => { throw executionError(error); });
    const timeout = AbortSignal.timeout(RunTimeoutMs);
    const signal = attempt.signal ? AbortSignal.any([attempt.signal, timeout]) : timeout;
    const id = attempt.task.id;
    let markdown = '';
    attempt.diagnosticStage='insight_model';
    try {
      signal.throwIfAborted();
      for await (const event of this.agent.execute({ ...payload, stream: false }, scope, scope.authMethod, signal, id)) {
        if (event.type === 'result') markdown = event.text;
      }
      signal.throwIfAborted();
    } catch (error) {
      if (error instanceof DomainError && isTemplateImageFailure(error.code))
        throw new InsightError(error.code,error.retryable,{cause:error});
      if (error instanceof DomainError && error.code === 'AI_TEMPLATE_AGENT_REJECTED')
        throw new InsightError('INSIGHT_PROVIDER_REJECTED', true,{cause:error});
      if (error instanceof DomainError && error.code === 'AI_TEMPLATE_AGENT_RESPONSE_INVALID')
        throw new InsightError(error.code,false,{cause:error});
      throw new InsightError(unknown,false,{cause:error});
    }
    // This generated part may contain text Markdown only. It never claims or renders a Resource.
    if (!markdown.trim() || markdown.length > MaxOutputChars || markdown.includes('\u0000') ||
        /\p{Surrogate}|!\[|<\/?[a-z!?]|asset:\/\//iu.test(markdown))
      throw new InsightError('AI_TEMPLATE_AGENT_RESPONSE_INVALID');

    // The caller fences the lease and commits both writes with task completion.
    const apply = async (tx: pg.PoolClient) => {
      await this.assets.saveInsight(tx, scope.userId, input, markdown).catch(error => { throw executionError(error); });
      const updated = await tx.query(`UPDATE ai_template_runs SET state='succeeded', result_text=$2, finished_at=clock_timestamp()
        WHERE id=$1 AND state='running' AND scene_key=$3`, [id, markdown, scene]);
      if (updated.rowCount !== 1) throw new InsightError(unknown);
    };
    attempt.diagnosticStage='insight_write_back';
    return { digest:hash(markdown), bytes:Buffer.byteLength(markdown), apply };
  }
}

// The caller holds the task lock. An uncertain dispatch stays terminal until the
// owner explicitly retries it after the waiting period.
export async function failInsightRun(tx: pg.PoolClient, task: TaskRow, code: string, retryable: boolean) {
  const uncertain = retryable && code !== 'INSIGHT_PROVIDER_REJECTED' && !isTemplateImageFailure(code);
  const run = await tx.query(`UPDATE ai_template_runs SET state='failed', error_code=$2, error_status=$3,
    finished_at=clock_timestamp() WHERE id=$1 AND scene_key=$4 AND state='running'`,
  [task.id, uncertain ? unknown : code, templateSourceErrorStatus(code) ?? (retryable || code === unknown ? 503 : 409), scene]);
  const errorCode = uncertain && run.rowCount ? unknown : code;
  await finalizeUnsuccessfulTaskTx(tx, task, {
    state: 'failed', errorCode, retryable: errorCode !== unknown && retryable && task.attempt_no < 9,
  });
  await publishAssetTaskChange(tx,task);
  return errorCode;
}

// Preserve an earlier uncertain dispatch in the attempt history.
export async function failInsightAttempt(tx: pg.PoolClient, task: TaskRow, code: string, retryable: boolean, abandoned = false) {
  const { rows: [prior] } = await tx.query(`SELECT 1 FROM task_attempts
    WHERE task_id=$1 AND error_code=$2 LIMIT 1`, [task.id, unknown]);
  const errorCode = await failInsightRun(tx, task, prior ? unknown : code, retryable);
  await tx.query(`UPDATE task_attempts SET state=$3,error_code=$4,finished_at=clock_timestamp()
    WHERE task_id=$1 AND attempt_no=$2 AND state='running'`,
  [task.id, task.attempt_no, abandoned ? 'abandoned' : 'failed', errorCode]);
}
