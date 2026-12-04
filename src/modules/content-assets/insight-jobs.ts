import type pg from 'pg';
import { readPublished } from '../ai-templates/catalog.js';
import { type Catalog, MaxOutputChars, MaxRenderedPromptChars, visibleTemplates } from '../ai-templates/model.js';
import { renderPrompt } from '../ai-templates/prompt-variables.js';
import { RunTimeoutMs } from '../ai-templates/runs.js';
import { OutlineError, type RecordingOutlineProvider } from '../funasr/recording-outline.js';
import { DomainError, transaction } from '../identity/store.js';
import type { Attempt } from '../tasks/execution.js';
import { lockOwnedAttemptTx } from '../tasks/lifecycle.js';
import { hash, type TaskRow } from '../tasks/model.js';
import { finalizeUnsuccessfulTaskTx } from '../tasks/reservations.js';
import { checkInsightInput, readInsightInput } from './insight.js';
import type { ContentAssetService } from './service.js';

const unknown = 'INSIGHT_OUTCOME_UNKNOWN';
const scene = 'content_asset_insight';

class InsightError extends Error {
  constructor(readonly code: string, readonly retryable = false) { super(code); }
}

function executionError(error: unknown) {
  return error instanceof DomainError ? new InsightError(error.code, error.statusCode >= 500) : error;
}

export class InsightJobs {
  constructor(private readonly pool: pg.Pool, private readonly provider: RecordingOutlineProvider | undefined,
    private readonly assets: ContentAssetService) {}

  private async prepare(tx: pg.PoolClient, attempt: Attempt) {
    const task = await lockOwnedAttemptTx(tx, attempt);
    if (!task) throw new InsightError('TASK_LEASE_LOST');
    if (!task.user_id || task.input_id !== task.id) throw new InsightError('INSIGHT_INPUT_UNAVAILABLE');
    const input = await readInsightInput(tx, task.user_id, task.id);
    if (task.external_reference !== 'insight:' + input.assetId) throw new InsightError('INSIGHT_INPUT_INVALID');
    const text = await checkInsightInput(tx, task.user_id, input);
    const { rows: [previous] } = await tx.query<{ state: string; request_hash: string; template_version: number }>(
      `SELECT state,request_hash,template_version FROM ai_template_runs
       WHERE id=$1 AND scene_key=$2 AND user_id=$3 AND content_asset_id=$4 AND source_revision=$5`,
      [task.id, scene, task.user_id, input.assetId, input.sourceRevision]);
    if (previous && previous.state !== 'failed') throw new InsightError(unknown, true);
    const publication = previous ? (await tx.query<{ catalog: Catalog; revision: number }>(
      'SELECT catalog,revision FROM ai_template_versions WHERE scene_key=$1 AND revision=$2',
      [scene, previous.template_version])).rows[0] : await readPublished(tx, scene);
    const template = publication && visibleTemplates(publication.catalog).find(item => item.itemKey === 'deep_insight');
    if (!template) throw new InsightError('AI_TEMPLATE_UNAVAILABLE', true);
    const prompt = renderPrompt(scene, template, input.title, {}, MaxRenderedPromptChars);
    if (!prompt) throw new InsightError('AI_TEMPLATE_PROMPT_INVALID', true);
    const payload = { prompt, text };
    const digest = hash(JSON.stringify(payload));
    // Persist the remote intent before dispatch. Explicit retry must reproduce the exact payload.
    if (previous) {
      if (previous.request_hash !== digest) throw new InsightError(unknown);
      await tx.query(`UPDATE ai_template_runs SET state='running',error_code=NULL,error_status=NULL,
        finished_at=NULL,deadline_at=clock_timestamp()+interval '1 day' WHERE id=$1`, [task.id]);
    } else {
      await tx.query(`INSERT INTO ai_template_runs(id,user_id,scene_key,item_key,template_version,content_asset_id,
        source_revision,idempotency_key,request_hash,trace_id,deadline_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,clock_timestamp()+interval '1 day')`,
      [task.id, task.user_id, scene, template.itemKey, publication.revision, input.assetId,
        input.sourceRevision, 'insight:' + task.id, digest, task.trace_id]);
    }
    return { userId: task.user_id, input, payload };
  }

  async execute(attempt: Attempt) {
    if (!this.provider) throw new InsightError('AI_TEMPLATE_EXECUTOR_UNAVAILABLE', true);
    const { userId, input, payload } = await transaction(this.pool, tx => this.prepare(tx, attempt))
      .catch(error => { throw executionError(error); });
    const timeout = AbortSignal.timeout(RunTimeoutMs);
    const signal = attempt.signal ? AbortSignal.any([attempt.signal, timeout]) : timeout;
    const id = attempt.task.id;
    let markdown: string;
    try {
      signal.throwIfAborted();
      markdown = await this.provider.generate(id, payload, signal);
      signal.throwIfAborted();
    } catch (error) {
      if (error instanceof OutlineError && error.code === 'RECORDING_OUTLINE_PROVIDER_REJECTED')
        throw new InsightError('INSIGHT_PROVIDER_REJECTED', true);
      if (error instanceof OutlineError && error.code === 'AI_TEMPLATE_AGENT_RESPONSE_INVALID')
        throw new InsightError(error.code);
      throw new InsightError(unknown, true);
    }
    // This generated part may contain text Markdown only. It never claims or renders a Resource.
    if (!markdown.trim() || markdown.length > MaxOutputChars || markdown.includes('\u0000') ||
        /\p{Surrogate}|!\[|<\/?[a-z!?]|asset:\/\//iu.test(markdown))
      throw new InsightError('AI_TEMPLATE_AGENT_RESPONSE_INVALID');

    // TaskEngine.finish fences the lease and commits both writes with the task result.
    const apply = async (tx: pg.PoolClient) => {
      await this.assets.saveInsight(tx, userId, input, markdown).catch(error => { throw executionError(error); });
      const updated = await tx.query(`UPDATE ai_template_runs SET state='succeeded', result_text=$2, finished_at=clock_timestamp()
        WHERE id=$1 AND state='running' AND scene_key=$3`, [id, markdown, scene]);
      if (updated.rowCount !== 1) throw new InsightError(unknown, true);
    };
    return { digest: hash(markdown), bytes: Buffer.byteLength(markdown), apply };
  }
}

// Both callers hold the task lock. A lost lease after dispatch or an earlier lost response
// must never allow automated resubmission, even if a later explicit retry is rejected.
export async function failInsightAttempt(tx: pg.PoolClient, task: TaskRow, code: string, retryable: boolean, abandoned = false) {
  const { rows: [prior] } = await tx.query(`SELECT 1 FROM task_attempts
    WHERE task_id=$1 AND error_code=$2 LIMIT 1`, [task.id, unknown]);
  const uncertain = abandoned || (retryable && code !== 'INSIGHT_PROVIDER_REJECTED');
  const run = await tx.query(`UPDATE ai_template_runs SET state='failed', error_code=$2, error_status=$3,
    finished_at=clock_timestamp() WHERE id=$1 AND scene_key=$4 AND state='running'`,
  [task.id, prior || uncertain ? unknown : code, retryable ? 503 : 409, scene]);
  const errorCode = prior || (uncertain && run.rowCount) ? unknown : code;
  await tx.query(`UPDATE task_attempts SET state=$3,error_code=$4,finished_at=clock_timestamp()
    WHERE task_id=$1 AND attempt_no=$2 AND state='running'`,
  [task.id, task.attempt_no, abandoned ? 'abandoned' : 'failed', errorCode]);
  await finalizeUnsuccessfulTaskTx(tx, task, { state: 'failed', errorCode, retryable: retryable && task.attempt_no < 9 });
}
