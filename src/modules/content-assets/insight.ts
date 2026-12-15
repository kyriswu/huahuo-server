import { randomUUID } from 'node:crypto';
import MarkdownIt from 'markdown-it';
import type pg from 'pg';
import { kbImages } from '../../lib/kb-images.js';
import { resolveTraceId } from '../../lib/trace.js';
import { MaxSourceChars } from '../ai-templates/model.js';
import { findAudioTranscript, readAudioTranscriptText } from '../funasr/transcript-data.js';
import { DomainError, type Scope } from '../identity/store.js';
import type { InsightExecutor } from './insight-executor.js';
import { event, insightKind, terminal, type TaskRow } from '../tasks/model.js';
import { originalAudioResource } from './original-audio.js';

export interface InsightInput {
  assetId: string;
  title: string;
  sourceRevision: string;
  contentRevision: string | null; // null for raw, decimal revision for a transcription
  targetRevision: string | null; // null means no persisted germination row
}

interface InsightStatus {
  insightStatus: 'idle' | 'processing' | 'succeeded' | 'failed';
  taskId?: string;
}

const reference = (id: string) => 'insight:' + id.toLowerCase();
const markdown = new MarkdownIt({ html: true });

// Use stored text only. Never resolve resources, fetch URLs or pass picture IDs to the Agent.
function readableText(raw: string): string {
  if (raw.length > MaxSourceChars) throw new DomainError(422, 'INSIGHT_SOURCE_INVALID');
  const pieces: string[] = [];
  let end = 0;
  for (const image of kbImages(raw)) {
    pieces.push(raw.slice(end, image.nodeStart), ' ');
    end = image.nodeEnd;
  }
  pieces.push(raw.slice(end));
  const text: string[] = [];
  for (const block of markdown.parse(pieces.join(''), {})) {
    if (block.type === 'fence' || block.type === 'code_block') text.push(block.content);
    if (block.type !== 'inline') continue;
    for (const token of block.children ?? []) {
      if (token.type === 'text' || token.type === 'code_inline') text.push(token.content);
      if (token.type === 'hardbreak' || token.type === 'softbreak') text.push('\n');
    }
    text.push('\n');
  }
  return text.join('').replace(/https?:\/\/[^\s<>]+/giu, '').trim();
}

async function lockedAsset(tx: pg.PoolClient, userId: string, id: string) {
  const { rows: [asset] } = await tx.query<{ title: string; asset_kind: string; processing_status: string }>(
    `SELECT a.title,a.asset_kind,a.processing_status FROM content_assets a JOIN users u ON u.id=a.user_id
     WHERE a.content_asset_id=$1 AND a.user_id=$2 AND a.state='active' AND u.status='active' AND u.deleted_at IS NULL
     FOR UPDATE OF a FOR SHARE OF u`, [id, userId]);
  if (!asset) throw new DomainError(404, 'CONTENT_ASSET_NOT_FOUND');
  return asset;
}

async function source(tx: pg.PoolClient, userId: string, id: string, asset: Awaited<ReturnType<typeof lockedAsset>>) {
  if (asset.processing_status !== 'ready') throw new DomainError(422, 'INSIGHT_SOURCE_INVALID');
  const target = (await tx.query<{ part_revision_id: string; content_markdown: string }>(
    "SELECT part_revision_id,content_markdown FROM content_asset_parts WHERE content_asset_id=$1 AND part='germination'", [id])).rows[0];
  if (target?.content_markdown.trim()) throw new DomainError(409, 'INSIGHT_TARGET_CHANGED');
  let sourceRevision: string;
  let contentRevision: string | null = null;
  let text: string;
  if (asset.asset_kind === 'audio') {
    const resource = await originalAudioResource(tx, userId, id);
    const ref = resource && await findAudioTranscript(tx, id, userId, resource, false);
    if (!ref) throw new DomainError(422, 'INSIGHT_SOURCE_INVALID');
    sourceRevision = ref.transcriptionId;
    ({ text, contentRevision } = await readAudioTranscriptText(tx, ref));
  } else {
    const raw = (await tx.query<{ part_revision_id: string; content_markdown: string }>(
      "SELECT part_revision_id,content_markdown FROM content_asset_parts WHERE content_asset_id=$1 AND part='raw'", [id])).rows[0];
    if (!raw) throw new DomainError(422, 'INSIGHT_SOURCE_INVALID');
    sourceRevision = raw.part_revision_id;
    text = readableText(raw.content_markdown);
  }
  if (text.length > MaxSourceChars || !/[\p{L}\p{N}]/u.test(text)) throw new DomainError(422, 'INSIGHT_SOURCE_INVALID');
  const input: InsightInput = { assetId: id, title: asset.title, sourceRevision, contentRevision, targetRevision: target?.part_revision_id ?? null };
  return { input, text };
}

function sameSource(a: InsightInput, b: InsightInput) {
  return a.sourceRevision === b.sourceRevision && a.contentRevision === b.contentRevision;
}

export async function checkInsightInput(tx: pg.PoolClient, userId: string, input: InsightInput) {
  const asset = await lockedAsset(tx, userId, input.assetId);
  const current = await source(tx, userId, input.assetId, asset);
  if (!sameSource(current.input, input)) throw new DomainError(409, 'AI_TEMPLATE_SOURCE_CHANGED');
  if (current.input.targetRevision !== input.targetRevision) throw new DomainError(409, 'INSIGHT_TARGET_CHANGED');
  return current.text;
}

// The successful run is the durable once-only receipt, even if the user clears the text.
async function state(tx: pg.PoolClient, userId: string, id: string, hasText: boolean) {
  const { rows: [row] } = await tx.query<Pick<TaskRow, 'state' | 'retryable' | 'error_code' | 'attempt_no'> & {
    id: string | null; success: string | null;
  }>(`SELECT t.id,t.state,t.retryable,t.error_code,t.attempt_no,
     (SELECT id FROM ai_template_runs WHERE user_id=$1 AND content_asset_id=$2
      AND scene_key='content_asset_insight' AND state='succeeded') AS success
    FROM (SELECT 1) anchor LEFT JOIN LATERAL (
      SELECT id,state,retryable,error_code,attempt_no FROM tasks
      WHERE user_id=$1 AND kind='content-asset.insight' AND external_reference=$3
      ORDER BY created_at DESC,id DESC LIMIT 1
    ) t ON true`, [userId, id, reference(id)]);
  let result: InsightStatus;
  if (row?.success) result = { insightStatus: 'succeeded', taskId: row.success };
  else if (hasText) result = { insightStatus: 'succeeded' };
  else if (!row?.id || row.state === 'cancelled') result = { insightStatus: 'idle' };
  else result = { insightStatus: terminal(row.state) ? 'failed' : 'processing', taskId: row.id };
  return { result, row };
}

export async function readInsightStatus(tx: pg.PoolClient, userId: string, id: string, hasText: boolean) {
  const { result } = await state(tx, userId, id, hasText);
  return { insightStatus: result.insightStatus, ...(result.taskId ? { insightTaskId: result.taskId } : {}) };
}

export async function readInsightInput(tx: pg.PoolClient, userId: string, taskId: string): Promise<InsightInput> {
  const row = (await tx.query<{ body: string }>(
    'SELECT body FROM task_inputs WHERE id=$1 AND user_id=$2 AND workspace_id IS NULL', [taskId, userId])).rows[0];
  if (!row) throw new DomainError(409, 'INSIGHT_INPUT_UNAVAILABLE');
  return JSON.parse(row.body) as InsightInput;
}

export async function assertInsightRetry(tx: pg.PoolClient, task: TaskRow) {
  const input = await readInsightInput(tx, task.user_id!, task.id);
  await checkInsightInput(tx, task.user_id!, input);
  const { result } = await state(tx, task.user_id!, input.assetId, false);
  if (result.insightStatus !== 'failed' || result.taskId !== task.id) throw new DomainError(409, 'TASK_RETRY_NOT_ALLOWED');
}

export async function enqueueInsight(tx: pg.PoolClient, scope: Scope, id: string, executor: InsightExecutor): Promise<InsightStatus> {
  const asset = await lockedAsset(tx, scope.userId, id);
  const target = (await tx.query<{ content_markdown: string }>(
    "SELECT content_markdown FROM content_asset_parts WHERE content_asset_id=$1 AND part='germination'", [id])).rows[0];
  const { result, row } = await state(tx, scope.userId, id, Boolean(target?.content_markdown.trim()));
  if (result.insightStatus === 'succeeded' || result.insightStatus === 'processing') return result;
  // A timeout may have executed. No replacement until the outcome is known.
  if (row?.error_code === 'INSIGHT_OUTCOME_UNKNOWN') return result;
  const { input } = await source(tx, scope.userId, id, asset);
  if (row?.id && row.state === 'failed' && (row.retryable || row.attempt_no >= 9)) {
    const previous = await readInsightInput(tx, scope.userId, row.id);
    if (sameSource(previous, input) && previous.targetRevision === input.targetRevision) return result;
  }
  const taskId = randomUUID();
  await tx.query('INSERT INTO task_inputs(id,user_id,body) VALUES($1,$2,$3)', [taskId, scope.userId, JSON.stringify(input)]);
  await tx.query(`INSERT INTO tasks(id,user_id,kind,queue,state,input_id,external_reference,trace_id,max_attempts,created_at)
    VALUES($1,$2,$3,'generation','queued',$1,$4,$5,1,clock_timestamp())`,
    [taskId, scope.userId, insightKind, reference(id), resolveTraceId(scope.traceId)]);
  await event(tx, taskId);
  await executor.claim(tx, scope, taskId);
  return { insightStatus: 'processing', taskId };
}
