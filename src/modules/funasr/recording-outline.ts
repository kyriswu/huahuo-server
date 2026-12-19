import { replaceContentAssetImages } from '../content-assets/content-asset-word-count.js';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { DomainError, transaction, type Scope, type TaskScope } from '../identity/store.js';
import { enqueueIntent, event, hash, initialOutlineKind, initialOutlineReference, linkOutlineKind, linkOutlineReference, newTaskMaxAttempts, type TaskRow } from '../tasks/model.js';
import { lockOwnedAttemptTx } from '../tasks/lifecycle.js';
import type { Attempt, TaskExecutor, TaskFailure } from '../tasks/execution.js';
import { readPublished } from '../ai-templates/catalog.js';
import { type Catalog, MaxOutputChars, MaxRenderedPromptChars, MaxSourceChars, visibleTemplates } from '../ai-templates/model.js';
import type { ContentAssetService } from '../content-assets/service.js';
import type { LinkImageInterpretations } from '../content-assets/link-image-interpretation.js';
import { readLinkOutlineText, storeLinkOutlineText, type LinkImageOutlineInput } from '../content-assets/link-outline-text.js';
import { matchPromptVariables, renderPrompt } from '../ai-templates/prompt-variables.js';
import { outlineReference, recordingOutlineKind } from './recording-status.js';
import { RunTimeoutMs } from '../ai-templates/runs.js';

export async function enqueueRecordingOutline(tx: pg.PoolClient, scope: TaskScope, assetId: string, revision: string) {
  // All callers hold the parent asset lock, including the ASR receipt transaction.
  const {rows:[input]} = await tx.query<OutlineTaskInput>(`SELECT a.title,p.part_revision_id AS "outlineRevision"
    FROM content_assets a LEFT JOIN content_asset_parts p ON p.content_asset_id=a.content_asset_id AND p.part='outline'
    WHERE a.content_asset_id=$1 AND a.user_id=$2`,[assetId,scope.userId]);
  if (!input) throw new OutlineError('RECORDING_INPUT_MISSING');
  await enqueueOutline(tx,scope,recordingOutlineKind,outlineReference(assetId,revision),input);
}

// The caller holds the asset lock. Consuming the opt-in and enqueuing share its transaction.
export async function enqueueInitialOutline(tx: pg.PoolClient, scope: TaskScope,
  assetId: string, rawRevision: string, raw: string) {
  if (!replaceContentAssetImages(raw,'').trim()) return;
  const { rows: [asset] } = await tx.query<{ title: string; outlineRevision: string; empty: boolean }>(
    `UPDATE content_assets a SET initial_outline_pending=false FROM content_asset_parts p
     WHERE a.content_asset_id=$1 AND a.user_id=$2 AND a.state='active' AND a.initial_outline_pending
       AND p.content_asset_id=a.content_asset_id AND p.part='outline'
     RETURNING a.title,p.part_revision_id AS "outlineRevision",
       (a.selected_outline_run_id IS NULL AND p.content_markdown='' AND p.revision=1) AS empty`, [assetId,scope.userId]);
  if (!asset || raw.length > MaxSourceChars) return;
  await enqueueOutline(tx,scope,initialOutlineKind,initialOutlineReference(assetId,rawRevision),
    {title:asset.title,outlineRevision:asset.empty ? asset.outlineRevision : null});
}

function boundedImageTexts(texts: string[]) {
  const text=texts.join('\n\n');
  if (text.length<=MaxSourceChars) return text;
  const maxPerImage=Math.floor((MaxSourceChars-2*(texts.length-1))/texts.length);
  return texts.map(value=>value.slice(0,maxPerImage).replace(/[\uD800-\uDBFF]$/u,'')).join('\n\n');
}

interface OutlineTaskInput extends LinkImageOutlineInput {
  sessionId?: string; authMethod?: Scope['authMethod']; title: string; outlineRevision: string | null;
  thoughts?: string;
}
// Structured snapshots have a task-owned input row keyed by task ID. Legacy recorder
// inputs with a different ID contain a user-supplied plain-text title.
async function readOutlineSnapshot(tx: pg.PoolClient, task: Pick<TaskRow,'id'|'user_id'|'input_id'|'kind'>) {
  const {rows:[input]} = await tx.query<{body:string; structured:boolean}>(`SELECT i.body,
    ($4::boolean OR EXISTS (SELECT 1 FROM task_inputs original WHERE original.id=$2
      AND original.user_id=$3 AND original.workspace_id IS NULL)) AS structured
    FROM task_inputs i WHERE i.id=$1 AND i.user_id=$3 AND i.workspace_id IS NULL`,
    [task.input_id,task.id,task.user_id,task.kind===linkOutlineKind]);
  if (!input) return;
  return input.structured ? JSON.parse(input.body) as OutlineTaskInput : {title:input.body,outlineRevision:null};
}

// A user-initiated retry keeps the original source and outline revision and replaces
// the session reference. Task inputs are immutable for the runtime roles.
export async function renewOutlineSession(tx: pg.PoolClient, taskId: string, scope: Scope) {
  const {rows:[task]} = await tx.query<TaskRow>('SELECT * FROM tasks WHERE id=$1 AND user_id=$2 FOR UPDATE',[taskId,scope.userId]);
  if (!task || !scope.authMethod) throw new DomainError(401,'AUTH_SESSION_EXPIRED');
  const snapshot = await readOutlineSnapshot(tx,task);
  if (snapshot?.sessionId === scope.sessionId && snapshot.authMethod === scope.authMethod) return;
  if (!snapshot && task.kind === linkOutlineKind) throw new DomainError(409,'LINK_INPUT_UNAVAILABLE');
  const assetId = task.external_reference?.split(':')[1];
  const {rows:[asset]} = await tx.query<{title:string}>(
    "SELECT title FROM content_assets WHERE content_asset_id=$1 AND user_id=$2 AND state='active'",[assetId,scope.userId]);
  if (!asset) throw new DomainError(409,'AI_TEMPLATE_SOURCE_CHANGED');
  const body = JSON.stringify({...snapshot,title:snapshot?.title ?? asset.title,outlineRevision:snapshot?.outlineRevision ?? null,
    sessionId:scope.sessionId,authMethod:scope.authMethod});
  const first = await tx.query('INSERT INTO task_inputs(id,user_id,body) VALUES($1,$2,$3) ON CONFLICT (id) DO NOTHING',
    [taskId,scope.userId,body]);
  let inputId = taskId;
  if (!first.rowCount) {
    inputId = randomUUID();
    await tx.query('INSERT INTO task_inputs(id,user_id,body) VALUES($1,$2,$3)',[inputId,scope.userId,body]);
  }
  await tx.query('UPDATE tasks SET input_id=$2 WHERE id=$1',[taskId,inputId]);
}

export async function enqueueLinkOutline(tx: pg.PoolClient, scope: Scope,
  asset: Awaited<ReturnType<ContentAssetService['saveExtractedLink']>>, thoughts?: string, interpretImages = false) {
  const input: OutlineTaskInput = {title:asset.title,outlineRevision:asset.parts.outline!.partRevisionId,thoughts,
    ...(interpretImages && {linkImageOutline:true})};
  return enqueueOutline(tx,scope,linkOutlineKind,linkOutlineReference(asset.contentAssetId,asset.parts.raw!.partRevisionId),input);
}

async function enqueueOutline(tx: pg.PoolClient, scope: TaskScope, kind: string, reference: string, input: OutlineTaskInput) {
  const id = randomUUID();
  // The shared ID distinguishes structured input from legacy recordings with a plain-text title.
  await tx.query('INSERT INTO task_inputs(id,user_id,body) VALUES ($1,$2,$3)',[id,scope.userId,JSON.stringify({...input,sessionId:scope.sessionId,authMethod:scope.authMethod})]);
  await tx.query(`INSERT INTO tasks(id,user_id,kind,queue,state,trace_id,max_attempts,external_reference,input_id)
    VALUES($1,$2,$3,'generation','queued',$4,$5,$6,$1)`, [id,scope.userId,kind,scope.traceId,newTaskMaxAttempts(),reference]);
  await enqueueIntent(tx,id);
  await event(tx,id);
  return id;
}

export interface OutlineInput { prompt: string; text: string; }
export type OutlineScope = Scope & { authMethod: 'bearer' | 'cookie' };
export interface RecordingOutlineProvider {
  generate(runId: string, input: OutlineInput, signal: AbortSignal, scope: OutlineScope): Promise<string>;
}

export class OutlineError extends Error {
  constructor(readonly code: string, readonly retryable = false) { super(code); }
}

async function readOutlineScope(tx: pg.PoolClient, task: TaskRow, snapshot: OutlineTaskInput): Promise<OutlineScope> {
  const {sessionId,authMethod} = snapshot;
  if (!task.user_id || !sessionId || (authMethod !== 'bearer' && authMethod !== 'cookie'))
    throw new OutlineError('AUTH_SESSION_EXPIRED');
  const session = await tx.query(`SELECT id FROM user_sessions WHERE id=$1 AND user_id=$2 AND revoked_at IS NULL
    AND expires_at>clock_timestamp() AND access_expires_at>clock_timestamp()`,[sessionId,task.user_id]);
  if (!session.rowCount) throw new OutlineError('AUTH_SESSION_EXPIRED');
  return {userId:task.user_id,sessionId,authMethod,traceId:task.trace_id};
}

export class RecordingOutlineJobs implements TaskExecutor {
  constructor(private readonly pool: pg.Pool, private readonly provider?: RecordingOutlineProvider,
    private readonly assets?: ContentAssetService, private readonly linkImages?: Pick<LinkImageInterpretations,'interpret'>) {}

  private async prepareLinkImageText(attempt: Attempt, assetId: string, revision: string) {
    const context = await transaction(this.pool, async tx => {
      const task = await lockOwnedAttemptTx(tx,attempt);
      if (!task) throw new OutlineError('TASK_LEASE_LOST');
      const snapshot = await readOutlineSnapshot(tx,task);
      if (!snapshot?.linkImageOutline || snapshot.linkImageText || snapshot.linkImageTextPartIds?.length) return;
      const scope = await readOutlineScope(tx,task,snapshot);
      const {rows:[source]} = await tx.query<{raw:string}>(`SELECT p.content_markdown AS raw FROM content_assets a
        JOIN content_asset_parts p ON p.content_asset_id=a.content_asset_id AND p.part='raw' AND p.part_revision_id=$3
        WHERE a.content_asset_id=$1 AND a.user_id=$2 AND a.state='active' AND (a.asset_kind='link' OR a.source_kind='link')`,[assetId,scope.userId,revision]);
      if (!source) throw new OutlineError('AI_TEMPLATE_SOURCE_CHANGED');
      return {snapshot,scope,raw:source.raw};
    });
    if (!context) return;
    if (!this.linkImages) throw new OutlineError('LINK_IMAGE_INTERPRETATION_UNAVAILABLE',true);
    let text: string;
    try {
      const signal = attempt.signal ?? new AbortController().signal;
      text = boundedImageTexts(await this.linkImages.interpret(context.scope,context.raw,signal));
    } catch {
      if (attempt.signal?.aborted) throw new OutlineError('TASK_LEASE_LOST');
      throw new OutlineError('LINK_IMAGE_INTERPRETATION_FAILED');
    }
    if (!text.trim()) throw new OutlineError('LINK_IMAGE_INTERPRETATION_FAILED');
    await transaction(this.pool, async tx => {
      const task = await lockOwnedAttemptTx(tx,attempt);
      if (!task) throw new OutlineError('TASK_LEASE_LOST');
      // Save the interpretation before contacting the outline model so outline
      // retries reuse the same text and never repeat completed image calls.
      const id = randomUUID();
      const body = await storeLinkOutlineText(tx,context.scope.userId,context.snapshot,text);
      await tx.query('INSERT INTO task_inputs(id,user_id,body) VALUES($1,$2,$3)',[id,context.scope.userId,body]);
      await tx.query('UPDATE tasks SET input_id=$2 WHERE id=$1',[task.id,id]);
    });
  }

  async execute(attempt: Attempt): Promise<{digest:string;bytes:number;apply?:(tx:pg.PoolClient)=>Promise<void>}> {
    const { task } = attempt;
    const [,assetId,revision] = (task.external_reference ?? '').split(':');
    if (!task.user_id || !assetId || !revision) throw new OutlineError('RECORDING_INPUT_MISSING');
    const isLink = task.kind === linkOutlineKind;
    if (isLink && !this.assets) throw new OutlineError('LINK_OUTLINE_NOT_CONFIGURED',true);
    if (isLink && !this.provider) throw new OutlineError('LINK_OUTLINE_PROVIDER_UNAVAILABLE',true);
    if (!this.provider) throw new OutlineError('RECORDING_OUTLINE_PROVIDER_UNAVAILABLE');
    if (!this.assets) throw new OutlineError('RECORDING_OUTLINE_NOT_CONFIGURED');
    if (isLink) await this.prepareLinkImageText(attempt,assetId,revision);
    const prepared = await transaction(this.pool, async tx => {
      const current = await lockOwnedAttemptTx(tx,attempt);
      if (!current) throw new OutlineError('TASK_LEASE_LOST');
      const snapshot = await readOutlineSnapshot(tx,current);
      const source = (await tx.query<{ text: string; asset_kind: string }>(`SELECT p.content_markdown AS text,a.asset_kind
        FROM content_assets a JOIN users u ON u.id=a.user_id AND u.status='active' AND u.deleted_at IS NULL
        JOIN content_asset_parts p ON p.content_asset_id=a.content_asset_id AND p.part='raw' AND p.part_revision_id=$3
        WHERE a.content_asset_id=$1 AND a.user_id=$2 AND a.state='active' AND (
          CASE WHEN $4::boolean THEN a.asset_kind IN ('creative','audio','file','image')
          WHEN $5='link' THEN (a.asset_kind='link' OR a.source_kind='link') ELSE a.source_kind=$5 END)
        FOR SHARE OF a`, [assetId,task.user_id,revision,task.kind===initialOutlineKind,isLink?'link':'recorder_card'])).rows[0];
      if (!source) throw new OutlineError('AI_TEMPLATE_SOURCE_CHANGED');
      // Drain image outlines queued by older writers without making another AI call.
      if (task.kind === initialOutlineKind && source.asset_kind === 'image') return { skipped: true };
      if (task.kind === initialOutlineKind) source.text = replaceContentAssetImages(source.text,'');
      if (isLink && snapshot?.linkImageOutline) source.text = await readLinkOutlineText(tx,task.user_id!,snapshot);
      const previous = (await tx.query<{state:string; error_code:string|null; result_text:string|null; request_hash:string; template_version:number; compiled_prompt:string|null}>(
        'SELECT state,error_code,result_text,request_hash,template_version,compiled_prompt FROM ai_template_runs WHERE id=$1 AND user_id=$2',
        [task.id,task.user_id])).rows[0];
      if (previous?.state === 'succeeded' && previous.result_text) return { result: previous.result_text };
      // The Agent does not deduplicate submissions. A durable running intent can
      // outlive its worker, even when no response reached this database.
      if (previous && !(previous.state === 'failed' && previous.error_code ===
          (isLink ? 'LINK_OUTLINE_PROVIDER_REJECTED' : 'RECORDING_OUTLINE_PROVIDER_REJECTED'))) {
        throw new OutlineError(isLink ? 'LINK_OUTLINE_OUTCOME_UNKNOWN' : 'RECORDING_OUTLINE_OUTCOME_UNKNOWN');
      }
      if (!snapshot) throw new OutlineError('AUTH_SESSION_EXPIRED');
      const publication = previous ? (await tx.query<{catalog:Catalog;revision:number;constants:[]}>(
        "SELECT catalog,revision,'[]'::jsonb AS constants FROM ai_template_versions WHERE scene_key='content_asset_outline' AND revision=$1",
        [previous.template_version])).rows[0] : await readPublished(tx,'content_asset_outline');
      if (!publication) throw new OutlineError('AI_TEMPLATE_UNAVAILABLE');
      const { catalog, revision: templateVersion } = publication;
      const template = visibleTemplates(catalog).find(item => item.itemKey === 'smart_outline');
      if (!template) throw new OutlineError('AI_TEMPLATE_UNAVAILABLE');
      if (!source.text.trim() || source.text.length > MaxSourceChars) throw new OutlineError('AI_TEMPLATE_SOURCE_INVALID');
      // Older and custom published templates may have no placeholder for the importer's instruction.
      const thoughts = snapshot.thoughts;
      const promptTemplate = thoughts && !matchPromptVariables(template.prompt).some(v => v.name === 'thoughts')
        ? {...template,prompt:template.prompt+'\n请优先按照以下用户要求从原文提取内容：\n{{thoughts}}'}
        : template;
      const prompt = previous?.compiled_prompt ?? renderPrompt('content_asset_outline',promptTemplate,snapshot.title,
        thoughts ? {thoughts} : {},MaxRenderedPromptChars,{constants: publication.constants});
      if (!prompt) throw new OutlineError('AI_TEMPLATE_PROMPT_INVALID');
      const input = { prompt, text: source.text };
      // Asset edits may have held the source lock longer than the worker lease.
      if (!await lockOwnedAttemptTx(tx,attempt)) throw new OutlineError('TASK_LEASE_LOST');
      const scope = await readOutlineScope(tx,task,snapshot);
      if (previous) {
        if (previous.request_hash !== hash(JSON.stringify(input))) {
          throw new OutlineError(isLink?'LINK_OUTLINE_OUTCOME_UNKNOWN':'RECORDING_OUTLINE_OUTCOME_UNKNOWN');
        }
        await tx.query(`UPDATE ai_template_runs SET state='running',error_code=NULL,error_status=NULL,
          finished_at=NULL,deadline_at=clock_timestamp()+interval '1 day' WHERE id=$1`,[task.id]);
        return { input, snapshot, scope };
      }
      const runKeyPrefix = task.kind===initialOutlineKind ? 'initial-outline:' : isLink ? 'link-outline:' : 'recorder-outline:';
      await tx.query(`INSERT INTO ai_template_runs(id,user_id,scene_key,item_key,template_version,content_asset_id,
        source_revision,idempotency_key,request_hash,trace_id,compiled_prompt,deadline_at)
        VALUES($1,$2,'content_asset_outline',$3,$4,$5,$6,$7,$8,$9,$10,clock_timestamp()+interval '1 day')`,
      [task.id,task.user_id,template.itemKey,templateVersion,assetId,revision,runKeyPrefix+task.id,hash(JSON.stringify(input)),task.trace_id,prompt]);
      return { input, snapshot, scope };
    });
    if (prepared.skipped) return {digest:hash(''),bytes:0};
    let text = prepared.result;
    if (!text) {
      const timeout = AbortSignal.timeout(RunTimeoutMs);
      const signal = attempt.signal ? AbortSignal.any([attempt.signal,timeout]) : timeout;
      try {
        signal.throwIfAborted();
        text = await this.provider.generate(task.id,prepared.input!,signal,prepared.scope!);
        signal.throwIfAborted();
      } catch (error) {
        if (error instanceof OutlineError && error.code==='RECORDING_OUTLINE_PROVIDER_REJECTED')
          throw new OutlineError(isLink?'LINK_OUTLINE_PROVIDER_REJECTED':'RECORDING_OUTLINE_PROVIDER_REJECTED',isLink);
        throw new OutlineError(isLink?'LINK_OUTLINE_OUTCOME_UNKNOWN':'RECORDING_OUTLINE_OUTCOME_UNKNOWN');
      }
      if (!text.trim() || text.length > MaxOutputChars || text.includes('\u0000')) throw new OutlineError('AI_TEMPLATE_AGENT_RESPONSE_INVALID');
      const markdown = text;
      const save = async (tx: pg.PoolClient) => {
        const source = (await tx.query(`SELECT 1 FROM content_assets a JOIN content_asset_parts p
          ON p.content_asset_id=a.content_asset_id AND p.part='raw' AND p.part_revision_id=$3
          JOIN users u ON u.id=a.user_id AND u.status='active' AND u.deleted_at IS NULL
          WHERE a.content_asset_id=$1 AND a.user_id=$2 AND a.state='active' FOR SHARE OF u`,[assetId,task.user_id,revision])).rowCount;
        if (!source) throw new OutlineError('AI_TEMPLATE_SOURCE_CHANGED');
        const updated = await tx.query(`UPDATE ai_template_runs SET result_text=$2,state='succeeded',finished_at=clock_timestamp()
          WHERE id=$1 AND state='running'`,[task.id,markdown]);
        if (updated.rowCount !== 1) throw new OutlineError(isLink?'LINK_OUTLINE_OUTCOME_UNKNOWN':'RECORDING_OUTLINE_OUTCOME_UNKNOWN');
        try {
          await this.assets!.autoSelectOutline(tx,prepared.scope!,
            assetId,task.id,prepared.snapshot?.outlineRevision ?? null);
        } catch (error) {
          if (error instanceof DomainError) throw new OutlineError(error.code);
          throw error;
        }
      };
      // Commit task completion, the run and its conditional selection together under the task lease.
      return {digest:hash(markdown),bytes:Buffer.byteLength(markdown),apply:save};
    }
    return {digest: hash(text),bytes: Buffer.byteLength(text)};
  }
}

// Keep the catalog/run read contract consistent with terminal worker errors.
export async function failRecordingOutlineRun(tx: pg.PoolClient, taskId: string, code: string) {
  const error = new DomainError(code === 'AI_TEMPLATE_SOURCE_CHANGED' ? 409 : 503,code);
  await tx.query(`UPDATE ai_template_runs SET state='failed',error_code=$2,error_status=$3,finished_at=clock_timestamp()
    WHERE id=$1 AND state='running'`,[taskId,error.code,error.statusCode]);
}

export async function applyOutlineFailure(tx: pg.PoolClient, task: TaskRow, failure: TaskFailure) {
  if (failure.state === 'failed' || failure.code === 'LINK_OUTLINE_PROVIDER_REJECTED') {
    await failRecordingOutlineRun(tx, task.id, failure.code);
  }
  if (failure.state === 'failed' && failure.code === 'AUTH_SESSION_EXPIRED') failure.retryable = true;
}
