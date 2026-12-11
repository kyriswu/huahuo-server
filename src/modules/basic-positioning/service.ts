import type pg from 'pg';
import { randomUUID } from 'node:crypto';
import { idempotent } from '../../lib/idempotency.js';
import { resolveTraceId } from '../../lib/trace.js';
import { readPublished } from '../ai-templates/catalog.js';
import { assertScope, audit, DomainError, lock, transaction, type Scope } from '../identity/store.js';
import { enqueueIntent, event, newTaskMaxAttempts, positioningKind, taskDto, type TaskRow } from '../tasks/model.js';
import { definition, nextQuestion, saveAnswer, snapshot, type Draft, type Definition } from './questionnaire.js';
import { schemaVersion, type PositioningResult } from './result.js';

type Progress = { draft: Draft; def: Definition; version: number; deferredAt: string | null; latest: string | null };
type Row = { questionnaire_version: string; business_mode: Draft['businessMode']; answers: Draft['answers'];
  version: string; deferred_at: Date | null; latest_analysis_id: string | null };

async function load(tx: pg.PoolClient, userId: string): Promise<Progress> {
  const { rows: [row] } = await tx.query<Row>(
    'SELECT * FROM basic_positioning_questionnaires WHERE user_id=$1', [userId]);
  const { rows: [bank] } = await tx.query<{ version: string; definition: unknown }>(
    `SELECT version,definition FROM basic_positioning_questionnaire_versions
     WHERE published_at IS NOT NULL AND CASE WHEN $1::text IS NULL THEN is_current ELSE version=$1 END`,
    [row?.questionnaire_version ?? null]);
  if (!bank) throw new DomainError(503, 'POSITIONING_QUESTIONNAIRE_UNAVAILABLE');
  return {
    def: definition(bank.definition), version: Number(row?.version ?? 0),
    deferredAt: row?.deferred_at?.toISOString() ?? null, latest: row?.latest_analysis_id ?? null,
    draft: { questionnaireVersion: bank.version, businessMode: row?.business_mode ?? null, answers: row?.answers ?? [] },
  };
}

function progress({ draft, def, version, deferredAt }: Progress) {
  return { ...draft, version, deferredAt, currentQuestion: nextQuestion(def, draft) };
}

async function activeReport(tx: pg.PoolClient, userId: string) {
  const { rows: [row] } = await tx.query<{ id: string; result_schema_version: string; result: PositioningResult }>(
    `SELECT a.id,a.result_schema_version,a.result FROM basic_positioning_questionnaires q
     JOIN basic_positioning_analyses a ON a.id=q.active_analysis_id AND a.user_id=q.user_id
     WHERE q.user_id=$1 AND a.completed_at IS NOT NULL`, [userId]);
  return row ? { analysisId: row.id, resultSchemaVersion: row.result_schema_version, ...row.result } : null;
}

export async function createPositioningInput(tx: pg.PoolClient, scope: Scope, analysisId: string) {
  const id = randomUUID();
  await tx.query('INSERT INTO task_inputs(id,user_id,body) VALUES($1,$2,$3)',
    [id, scope.userId, JSON.stringify({ analysisId, sessionId: scope.sessionId, authMethod: scope.authMethod ?? 'bearer' })]);
  return id;
}

export class BasicPositioning {
  constructor(private readonly pool: pg.Pool, private readonly secret: string) {}

  // Consumers choose their projection without accessing the draft or an in-flight analysis.
  async readProfile<T>(scope: Scope, select: (result: PositioningResult) => T) {
    return transaction(this.pool, async tx => {
      await assertScope(tx, scope);
      const report = await activeReport(tx, scope.userId);
      if (!report) return null;
      const { analysisId, resultSchemaVersion, ...result } = report;
      return { analysisId, resultSchemaVersion, data: select(result) };
    });
  }

  get(scope: Scope) {
    return transaction(this.pool, async tx => {
      await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      await assertScope(tx, scope);
      const state = await load(tx, scope.userId);
      const task = state.latest && (await tx.query<TaskRow>(
        `SELECT t.* FROM basic_positioning_analyses a JOIN tasks t ON t.id=a.task_id AND t.user_id=a.user_id
         WHERE a.id=$1 AND a.user_id=$2 AND t.kind=$3`, [state.latest, scope.userId, positioningKind])).rows[0];
      return { ...progress(state), latestTask: task ? taskDto(task) : null, report: await activeReport(tx, scope.userId) };
    });
  }

  private write<T>(scope: Scope, key: string, op: string, input: { expectedVersion: number },
    run: (tx: pg.PoolClient, state: Progress) => Promise<T>) {
    return transaction(this.pool, async tx => {
      await assertScope(tx, scope);
      return idempotent(tx, this.secret, scope.userId, op, key, input, async () => {
        // A user's first write has no row to lock. All writers acquire this lock before reading.
        await lock(tx, 'basic-positioning:' + scope.userId);
        const state = await load(tx, scope.userId);
        if (state.version !== input.expectedVersion) throw new DomainError(409, 'POSITIONING_VERSION_CONFLICT');
        const result = await run(tx, state);
        await audit(tx, scope, op);
        return result;
      });
    });
  }

  save(scope: Scope, key: string, expectedVersion: number, answer?: { questionId: string; answer: string }) {
    const op = answer ? 'basic-positioning.answer' : 'basic-positioning.defer';
    const input = { expectedVersion, ...answer };
    return this.write(scope, key, op, input, async (tx, state) => {
      const draft = answer ? saveAnswer(state.def, state.draft, answer.questionId, answer.answer) : state.draft;
      const next = nextQuestion(state.def, draft);
      const { rows: [saved] } = await tx.query<{ deferred_at: Date | null }>(
        `INSERT INTO basic_positioning_questionnaires
          (user_id,questionnaire_version,business_mode,current_question_id,answers,deferred_at,version)
         VALUES ($1,$2,$3,$4,$5,CASE WHEN $6 THEN now() END,$7)
         ON CONFLICT (user_id) DO UPDATE SET business_mode=excluded.business_mode,
           current_question_id=excluded.current_question_id,answers=excluded.answers,deferred_at=excluded.deferred_at,
           version=excluded.version,updated_at=now() RETURNING deferred_at`,
        [scope.userId, draft.questionnaireVersion, draft.businessMode, next?.id ?? null,
          JSON.stringify(draft.answers), !answer, state.version + 1]);
      return progress({ ...state, draft, version: state.version + 1, deferredAt: saved?.deferred_at?.toISOString() ?? null });
    });
  }

  submit(scope: Scope, key: string, expectedVersion: number) {
    return this.write(scope, key, 'basic-positioning.submit', { expectedVersion }, async (tx, state) => {
      const input = snapshot(state.def, state.draft);
      const { rows: [prior] } = await tx.query<{ task_id: string }>(
        'SELECT task_id FROM basic_positioning_analyses WHERE user_id=$1 AND questionnaire_revision=$2',
        [scope.userId, state.version]);
      if (prior) return { taskId: prior.task_id };
      const { catalog, revision } = await readPublished(tx, 'basic_positioning');
      const item = catalog.items[0];
      if (item?.kind !== 'template' || item.itemKey !== 'basic_positioning' || !item.enabled || !item.prompt.trim())
        throw new DomainError(503, 'POSITIONING_TEMPLATE_UNAVAILABLE');

      const id = randomUUID(), taskId = randomUUID();
      await tx.query(`INSERT INTO basic_positioning_analyses
        (id,user_id,questionnaire_revision,questionnaire_version,business_mode,answers_snapshot,task_id,prompt_version,result_schema_version)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [id, scope.userId, state.version, input.questionnaireVersion, input.businessMode, JSON.stringify(input), taskId, String(revision), schemaVersion]);
      const inputId = await createPositioningInput(tx, scope, id);
      await tx.query(`INSERT INTO tasks(id,user_id,kind,queue,input_id,state,trace_id,max_attempts)
        VALUES ($1,$2,$3,'ai',$4,'queued',$5,$6)`,
      [taskId, scope.userId, positioningKind, inputId, resolveTraceId(scope.traceId), newTaskMaxAttempts()]);
      await enqueueIntent(tx, taskId);
      await event(tx, taskId);
      await tx.query(`UPDATE basic_positioning_questionnaires SET latest_analysis_id=$2,deferred_at=NULL,updated_at=now()
        WHERE user_id=$1`, [scope.userId, id]);
      return { taskId };
    });
  }
}
