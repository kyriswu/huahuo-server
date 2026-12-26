import type pg from 'pg';
import type { AssetKind } from '../../contracts/asset-kind.js';
import type { ContentStatus } from '../../contracts/content-status.js';
import { outlineReference, readRecordingProcessing, recordingOutlineKind } from '../funasr/recording-status.js';
import { RECORDER_SOURCE_KIND } from '../recorder-sync/source.js';
import {
  initialOutlineKind, initialOutlineReference, linkOutlineKind, linkOutlineReference,
  terminal, type TaskRow, type TaskState,
} from '../tasks/model.js';
import { canRetryRuntime } from '../tasks/service.js';
import { readInsightStatus } from './insight.js';
import { templateSourceErrorMessage } from '../ai-templates/source-errors.js';

interface OutlineAsset {
  content_asset_id: string;
  asset_kind: AssetKind;
  source_kind: string;
  processing_status: ContentStatus;
  initial_outline_pending: boolean;
  selected_outline_run_id: string | null;
}

type PartStatus = 'idle' | 'pending' | 'processing' | 'ready' | 'failed' | 'skipped';

function status(status: PartStatus, taskId: string | null = null) {
  return { status, taskId, error: null };
}

async function failure(tx: pg.PoolClient, task: TaskRow, message: string) {
  const retryable = task.attempt_no < 9 && await canRetryRuntime(tx,task);
  return {
    status: 'failed' as const, taskId: task.id,
    error: { code: task.error_code ?? 'TASK_EXECUTION_FAILED', message: templateSourceErrorMessage(task.error_code) ?? message, retryable },
  };
}

export async function readGerminationStatus(tx: pg.PoolClient, userId: string, id: string, hasText: boolean) {
  const { result, row } = await readInsightStatus(tx,userId,id,hasText);
  if (result.insightStatus === 'failed' && row?.id) return failure(tx,row,'深度洞察生成失败');
  return status(result.insightStatus === 'succeeded' ? 'ready' : result.insightStatus, result.taskId);
}

export async function readDocumentImportStatus(tx: pg.PoolClient, userId: string,
  asset: Pick<OutlineAsset, 'content_asset_id' | 'asset_kind' | 'processing_status' | 'initial_outline_pending'>,
  revision?: string): Promise<ContentStatus> {
  if (!revision || !asset.initial_outline_pending || asset.asset_kind !== 'file') return asset.processing_status;
  const {rows:[shared]}=await tx.query<{state:TaskState|null}>(`SELECT t.state FROM content_asset_parts p
    JOIN file_documents d ON d.id=p.pending_file_document_id AND d.user_id=$2
    LEFT JOIN tasks t ON t.id=d.task_id AND t.user_id=d.user_id
    WHERE p.content_asset_id=$1 AND p.part='raw' AND p.part_revision_id=$3`,[asset.content_asset_id,userId,revision]);
  if (shared) return !shared.state || ['failed','cancelled'].includes(shared.state) ? 'failed' : 'processing';
  return asset.processing_status;
}

async function prerequisite(tx: pg.PoolClient, asset: OutlineAsset) {
  if (asset.asset_kind==='file' && (await tx.query("SELECT 1 FROM content_asset_parts WHERE content_asset_id=$1 AND part='raw' AND pending_file_document_id IS NOT NULL",[asset.content_asset_id])).rowCount)
    return status('idle');
  if (asset.processing_status === 'processing') return status('pending');
  if (asset.processing_status === 'failed') return status('skipped');
  return status('idle');
}

export async function readOutlineStatus(tx: pg.PoolClient, userId: string, asset: OutlineAsset, hasText: boolean) {
  const id = asset.content_asset_id;
  if (hasText && !asset.selected_outline_run_id) return status('ready');
  const { rows: [raw] } = await tx.query<{part_revision_id:string}>(
    "SELECT part_revision_id FROM content_asset_parts WHERE content_asset_id=$1 AND part='raw'", [id]);
  const revision = raw?.part_revision_id;
  if (!revision) return status(hasText ? 'ready' : 'idle');
  const { rows: [task] } = await tx.query<TaskRow>(`
    SELECT * FROM tasks WHERE user_id=$1 AND workspace_id IS NULL AND (
      (kind=$2 AND external_reference=$3) OR (kind=$4 AND external_reference=$5)
      OR (kind=$6 AND external_reference=$7))
    ORDER BY created_at DESC,id DESC LIMIT 1`, [
    userId, initialOutlineKind, initialOutlineReference(id,revision), linkOutlineKind, linkOutlineReference(id,revision),
    recordingOutlineKind, outlineReference(id,revision),
  ]);
  // A saved or manually edited outline takes precedence over a background candidate.
  if (hasText) return status('ready',task && task.id === asset.selected_outline_run_id ? task.id : null);
  if (!task) return prerequisite(tx,asset);
  if (!terminal(task.state)) return status('processing',task.id);
  if (task.state !== 'failed') return status('skipped',task.id);
  const failed = await failure(tx,task,'纲要生成失败');
  if (asset.source_kind === RECORDER_SOURCE_KIND && task.kind === recordingOutlineKind) {
    const processing = await readRecordingProcessing(tx,userId,id);
    failed.error.retryable = processing?.taskId === task.id && processing.allowedActions.includes('retry');
  }
  return failed;
}
