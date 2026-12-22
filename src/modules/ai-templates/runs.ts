import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { AppConfig } from '../../config/config.js';
import { filePartBody } from '../file-documents/repository.js';

import { canonical, digest } from '../../lib/crypto.js';
import { assertScope, DomainError, lock, transaction, type Scope } from '../identity/store.js';
import { linkOutlineKind, linkOutlineReference } from '../tasks/model.js';
import { readLinkOutlineText, type LinkImageOutlineInput } from '../content-assets/link-outline-text.js';
import { PublishedTemplates } from './published.js';
import { listCatalog, MaxRenderedPromptChars, MaxSourceChars, visibleTemplates, type RunRequest, type PublicSceneKey } from './model.js';
import { renderPrompt } from './prompt-variables.js';

type RunRow = {
  id: string; scene_key: PublicSceneKey; item_key: string; template_version: number;
  content_asset_id: string | null; source_revision: string | null; request_hash: string; expired: boolean;
  state: 'running' | 'succeeded' | 'failed'; result_text: string | null; error_code: string | null; error_status: number | null;
};
type Source = { title: string; source_kind: string; asset_kind: string; content_markdown: string; part_revision_id: string };
const fields = `id, scene_key, item_key, template_version, content_asset_id, source_revision, request_hash,
  state, result_text, error_code, error_status, deadline_at <= clock_timestamp() AS expired`;

export const RunTimeoutMs = 90_000;

async function readSource(tx: pg.PoolClient, userId: string, contentAssetId: string, includeContent = false, config?:AppConfig) {
  // Lock the content asset before reading its parts, matching the write path.
  const { rows: [contentAsset] } = await tx.query<Pick<Source, 'title' | 'source_kind' | 'asset_kind'>>(
    `SELECT asset.title, asset.source_kind, asset.asset_kind FROM content_assets asset
     WHERE asset.content_asset_id=$1 AND asset.user_id=$2 AND asset.state='active' FOR SHARE OF asset`, [contentAssetId, userId],
  );
  if (!contentAsset) throw new DomainError(404, 'CONTENT_ASSET_NOT_FOUND');
  const { rows: [part] } = await tx.query<Pick<Source, 'content_markdown' | 'part_revision_id'>&{file_document_id:string|null}>(
    `SELECT CASE WHEN $2 THEN content_markdown ELSE '' END AS content_markdown, part_revision_id,file_document_id
     FROM content_asset_read_parts WHERE content_asset_id=$1 AND part='raw'`, [contentAssetId, includeContent],
  );
  if (!part) throw new DomainError(404, 'CONTENT_ASSET_PART_NOT_FOUND');
  if (includeContent && part.file_document_id) part.content_markdown=await filePartBody(tx,config,userId,part);
  return { ...contentAsset, ...part };
}

function assertSourceRevision(source: Source, revision: string) {
  if (source.part_revision_id !== revision.toLowerCase()) throw new DomainError(409, 'AI_TEMPLATE_SOURCE_CHANGED');
}

async function readOutlineText(tx: pg.PoolClient, userId: string, contentAssetId: string, source: Source) {
  if (source.asset_kind !== 'link' && source.source_kind !== 'link') return source.content_markdown;

  // The import job identifies the asset, while the outline reference pins its raw revision.
  const { rows: [snapshot] } = await tx.query<{ body: string }>(
    `SELECT input.body
     FROM content_jobs job
     JOIN tasks outline ON outline.id=job.outline_task_id AND outline.user_id=$2 AND outline.kind=$3
       AND outline.workspace_id IS NULL AND outline.external_reference=$4
     JOIN task_inputs input ON input.id=outline.input_id AND input.user_id=$2 AND input.workspace_id IS NULL
     WHERE job.content_asset_id=$1 AND job.operation='import' AND job.source_platform='xiaohongshu'
       AND job.source_content_type='article'
     ORDER BY outline.created_at DESC, outline.id DESC LIMIT 1`,
    [contentAssetId, userId, linkOutlineKind, linkOutlineReference(contentAssetId, source.part_revision_id)],
  );
  if (!snapshot) return source.content_markdown;
  const interpretation = JSON.parse(snapshot.body) as LinkImageOutlineInput;
  return interpretation.linkImageOutline === true ? readLinkOutlineText(tx, userId, interpretation) : source.content_markdown;
}

async function writeFailure(tx: pg.PoolClient, id: string, error: DomainError) {
  const { rows: [row] } = await tx.query<RunRow>(
    `UPDATE ai_template_runs SET state='failed', error_code=$2, error_status=$3, finished_at=clock_timestamp()
     WHERE id=$1 AND state='running' RETURNING ${fields}`, [id, error.code, error.statusCode],
  );
  return row;
}

async function expireRun(tx: pg.PoolClient, row: RunRow) {
  if (row.state === 'running' && row.expired) {
    const expired = await writeFailure(tx, row.id, new DomainError(504, 'AI_TEMPLATE_TIMEOUT'));
    if (expired) return expired;
    const current = await tx.query<RunRow>(`SELECT ${fields} FROM ai_template_runs WHERE id=$1`, [row.id]);
    return current.rows[0]!;
  }
  return row;
}

export function runData(row: RunRow) {
  if (row.state === 'failed') throw new DomainError(row.error_status!, row.error_code!);
  const base = { runId: row.id, sceneKey: row.scene_key, itemKey: row.item_key, templateVersion: row.template_version };
  if (row.state === 'running') return { ...base, state: 'running' as const };
  const result = row.scene_key === 'content_asset_outline'
    ? { contentAssetId: row.content_asset_id!, sourceRevision: row.source_revision!, outlineMarkdown: row.result_text! }
    : { text: row.result_text! };
  return { ...base, state: 'succeeded' as const, result };
}

export class AiTemplateRuns {
  constructor(private readonly pool: pg.Pool, private readonly config?:AppConfig,
    private readonly publications = new PublishedTemplates()) {}

  async list(scene: PublicSceneKey, parentKey: string | undefined, scope: Scope) {
    const { catalog, revision } = await this.publications.directoryForSession(this.pool, scope, scene);
    return { sceneKey: scene, parentKey: parentKey ?? null, revision, ...listCatalog(catalog, parentKey) };
  }

  async begin(scope: Scope, key: string, request: RunRequest, executorAvailable: boolean) {
    const { variables = {}, ...payload } = request;
    const entries = Object.entries(variables).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
    // The old payload hash remains valid when variables are omitted or empty.
    const candidate = await this.publications.candidate(request.sceneKey);
    const requestHash = digest(canonical(entries.length ? [payload, entries] : payload));
    return transaction(this.pool, async tx => {
      await assertScope(tx, scope);

      await lock(tx, canonical(['ai-template', scope.userId, key]));
      const { rows: [previous] } = await tx.query<RunRow>(
        `SELECT ${fields} FROM ai_template_runs WHERE user_id=$1 AND idempotency_key=$2`,
        [scope.userId, key],
      );
      if (previous) {
        if (previous.scene_key !== request.sceneKey || previous.request_hash !== requestHash) throw new DomainError(409, 'IDEMPOTENCY_CONFLICT');
        if (previous.content_asset_id) await readSource(tx, scope.userId, previous.content_asset_id);
        return { run: await expireRun(tx, previous) };
      }

      const { catalog, revision, constants } = await this.publications.read(tx, request.sceneKey, candidate);
      const template = visibleTemplates(catalog).find(item => item.itemKey === request.itemKey);
      if (!template) throw new DomainError(404, 'AI_TEMPLATE_UNAVAILABLE');
      if (!executorAvailable) throw new DomainError(503, 'AI_TEMPLATE_EXECUTOR_UNAVAILABLE');

      let contentAssetId: string | null = null;
      let sourceRevision: string | null = null;
      let sourceTitle = '';
      let text: string;
      if (request.sceneKey === 'content_asset_outline') {
        const source = await readSource(tx, scope.userId, request.input.contentAssetId, true,this.config);
        assertSourceRevision(source, request.input.sourceRevision);
        contentAssetId = request.input.contentAssetId;
        sourceRevision = source.part_revision_id;
        sourceTitle = source.title;
        text = await readOutlineText(tx, scope.userId, contentAssetId, source);
      } else {
        text = request.input.text;
      }
      if (!text.trim() || text.length > MaxSourceChars || text.includes('\u0000')) {
        throw new DomainError(400, 'AI_TEMPLATE_SOURCE_INVALID');
      }
      const prompt = renderPrompt(request.sceneKey, template, sourceTitle, variables, MaxRenderedPromptChars, { constants });
      if (!prompt || prompt.includes('\u0000')) {
        throw new DomainError(400, 'AI_TEMPLATE_PROMPT_INVALID');
      }
      const { rows: [run] } = await tx.query<RunRow>(
        `INSERT INTO ai_template_runs (id, user_id, scene_key, item_key, template_version,
          content_asset_id, source_revision, idempotency_key, request_hash, trace_id, deadline_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,clock_timestamp()+$11*interval '1 millisecond')
         RETURNING ${fields}`,
        [randomUUID(), scope.userId, request.sceneKey, template.itemKey, revision,
          contentAssetId, sourceRevision, key, requestHash, scope.traceId, RunTimeoutMs + 5_000],
      );
      return { run: run!, input: { prompt, text } };
    });
  }

  complete(scope: Scope, run: RunRow, text: string, signal: AbortSignal) {
    return transaction(this.pool, async tx => {
      await assertScope(tx, scope);

      if (run.content_asset_id) assertSourceRevision(await readSource(tx, scope.userId, run.content_asset_id), run.source_revision!);
      signal.throwIfAborted();
      const { rows: [row] } = await tx.query<RunRow>(
        `UPDATE ai_template_runs SET state='succeeded', result_text=$2, finished_at=clock_timestamp()
         WHERE id=$1 AND state='running' AND deadline_at>clock_timestamp() RETURNING ${fields}`, [run.id, text],
      );
      if (!row) throw new DomainError(504, 'AI_TEMPLATE_TIMEOUT');
      return row;
    });
  }

  async fail(runId: string, error: DomainError) {
    await transaction(this.pool, tx => writeFailure(tx, runId, error));
  }

  get(scope: Scope, runId: string) {
    return transaction(this.pool, async tx => {
      await assertScope(tx, scope);

      const { rows: [row] } = await tx.query<RunRow>(
        `SELECT ${fields} FROM ai_template_runs WHERE id=$1 AND user_id=$2
         AND scene_key IN ('content_asset_outline','editor_polish')`,
        [runId, scope.userId],
      );
      if (!row) throw new DomainError(404, 'AI_TEMPLATE_RUN_NOT_FOUND');
      if (row.content_asset_id) await readSource(tx, scope.userId, row.content_asset_id);
      return expireRun(tx, row);
    });
  }

  outlineResults(scope: Scope, contentAssetId: string) {
    return transaction(this.pool, async tx => {
      await assertScope(tx, scope);

      const source = await readSource(tx, scope.userId, contentAssetId);
      const { rows } = await tx.query<{ id: string; item_key: string; template_version: number; finished_at: Date }>(
        `SELECT DISTINCT ON (item_key) id, item_key, template_version, finished_at FROM ai_template_runs
         WHERE content_asset_id=$1 AND source_revision=$2 AND user_id=$3
           AND scene_key='content_asset_outline' AND state='succeeded'
         ORDER BY item_key, finished_at DESC, id DESC`, [contentAssetId, source.part_revision_id, scope.userId],
      );
      return {
        contentAssetId,
        sourceRevision: source.part_revision_id,
        items: rows.map(row => ({
          runId: row.id, itemKey: row.item_key, templateVersion: row.template_version, generatedAt: row.finished_at.toISOString(),
        })),
      };
    });
  }
}
