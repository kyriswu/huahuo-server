import type pg from 'pg';
import { randomUUID } from 'node:crypto';
import { idempotent } from '../../lib/idempotency.js';
import { resolveTraceId } from '../../lib/trace.js';
import { readPublished } from '../ai-templates/catalog.js';
import { assertScope, audit, DomainError, lock, transaction, type Scope } from '../identity/store.js';
import { enqueueIntent, event, newTaskMaxAttempts, positioningKind, taskDto, type TaskRow } from '../tasks/model.js';
import { definition, snapshot, type Submission } from './questionnaire.js';
import { schemaVersion, type PositioningResult } from './result.js';

async function loadBank(tx: pg.PoolClient, version?: string) {
  const { rows: [bank] } = await tx.query<{ version: string; definition: unknown }>(
    `SELECT version,definition FROM basic_positioning_questionnaire_versions
     WHERE published_at IS NOT NULL AND CASE WHEN $1::text IS NULL THEN is_current ELSE version=$1 END`,
    [version ?? null]);
  if (!bank || bank.version === 'v1') {
    if (version) throw new DomainError(409, 'POSITIONING_QUESTIONNAIRE_VERSION_INVALID');
    throw new DomainError(503, 'POSITIONING_QUESTIONNAIRE_UNAVAILABLE');
  }
  return { questionnaireVersion: bank.version, ...definition(bank.definition) };
}

async function activeReport(tx: pg.PoolClient, userId: string) {
  const { rows: [row] } = await tx.query<{
    analysisId: string; resultSchemaVersion: string; markdown: string | null; profile: Omit<PositioningResult, 'markdown'>;
  }>(`SELECT basic_positioning_version AS version, basic_positioning_source_analysis_id AS "analysisId",
            basic_positioning_result_schema_version AS "resultSchemaVersion",
            basic_positioning_markdown AS markdown, basic_positioning_profile AS profile
       FROM user_digital_twins WHERE user_id=$1 AND basic_positioning_version>0
       UNION ALL
       SELECT version,id,result_schema_version,result->>'markdown',result-'markdown'
       FROM basic_positioning_analyses WHERE user_id=$1 AND is_active
       ORDER BY version DESC LIMIT 1`, [userId]);
  if (!row) return null;
  const { analysisId, resultSchemaVersion, markdown, profile } = row;
  return { analysisId, resultSchemaVersion, facts: profile.facts, recommendations: profile.recommendations,
    ...(markdown === null ? {} : { markdown }) };
}

export async function createPositioningInput(tx: pg.PoolClient, scope: Scope, analysisId: string) {
  const id = randomUUID();
  await tx.query('INSERT INTO task_inputs(id,user_id,body) VALUES($1,$2,$3)',
    [id, scope.userId, JSON.stringify({ analysisId, sessionId: scope.sessionId, authMethod: scope.authMethod ?? 'bearer' })]);
  return id;
}

export class BasicPositioning {
  constructor(private readonly pool: pg.Pool, private readonly secret: string) {}

  // Consumers choose their projection without accessing answers or an in-flight analysis.
  async readProfile<T>(scope: Scope, select: (result: PositioningResult) => T) {
    return transaction(this.pool, async tx => {
      await assertScope(tx, scope);
      const report = await activeReport(tx, scope.userId);
      if (!report) return null;
      const { analysisId, resultSchemaVersion, ...result } = report;
      return { analysisId, resultSchemaVersion, data: select(result) };
    });
  }

  questionnaire(scope: Scope) {
    return transaction(this.pool, async tx => {
      await assertScope(tx, scope);
      return loadBank(tx);
    });
  }

  get(scope: Scope) {
    return transaction(this.pool, async tx => {
      await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      await assertScope(tx, scope);
      const { rows: [task] } = await tx.query<TaskRow>(
        `SELECT t.* FROM basic_positioning_analyses a JOIN tasks t ON t.id=a.task_id AND t.user_id=a.user_id
         WHERE a.user_id=$1 AND t.kind=$2 ORDER BY a.version DESC LIMIT 1`, [scope.userId, positioningKind]);
      return { latestTask: task ? taskDto(task) : null, report: await activeReport(tx, scope.userId) };
    });
  }

  submit(scope: Scope, key: string, body: Submission) {
    return transaction(this.pool, async tx => {
      await assertScope(tx, scope);
      return idempotent(tx, this.secret, scope.userId, 'basic-positioning.submit', key, body, async () => {
        const input = snapshot(await loadBank(tx, body.questionnaireVersion), body);
        const { catalog, revision } = await readPublished(tx, 'basic_positioning');
        const item = catalog.items[0];
        if (item?.kind !== 'template' || item.itemKey !== 'basic_positioning' || !item.enabled || !item.prompt.trim())
          throw new DomainError(503, 'POSITIONING_TEMPLATE_UNAVAILABLE');

        const id = randomUUID(), taskId = randomUUID();
        await lock(tx, 'basic-positioning:' + scope.userId);
        await tx.query(`INSERT INTO basic_positioning_analyses
          (id,user_id,version,questionnaire_version,business_mode,answers_snapshot,task_id,prompt_version,result_schema_version)
          VALUES ($1,$2,(SELECT coalesce(max(version),0)+1 FROM basic_positioning_analyses WHERE user_id=$2),$3,$4,$5,$6,$7,$8)`,
        [id, scope.userId, input.questionnaireVersion, input.businessMode, JSON.stringify(input), taskId, String(revision), schemaVersion]);
        const inputId = await createPositioningInput(tx, scope, id);
        await tx.query(`INSERT INTO tasks(id,user_id,kind,queue,input_id,state,trace_id,max_attempts)
          VALUES ($1,$2,$3,'ai',$4,'queued',$5,$6)`,
        [taskId, scope.userId, positioningKind, inputId, resolveTraceId(scope.traceId), newTaskMaxAttempts()]);
        await enqueueIntent(tx, taskId);
        await event(tx, taskId);
        await audit(tx, scope, 'basic-positioning.submit', id);
        return { taskId };
      });
    });
  }
}
