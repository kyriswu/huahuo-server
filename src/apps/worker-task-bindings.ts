import type pg from 'pg';
import { recordingOutlineKind } from '../modules/funasr/recording-status.js';
import { RecordingOutlineJobs } from '../modules/funasr/recording-outline.js';
import { chatKind } from '../modules/chat/model.js';
import { enrollmentKind, voiceprintMatchKind } from '../modules/voiceprint/model.js';
import {
  extractOriginalKind, funAsrTaskKind, hash, initialOutlineKind, insightKind,
  linkExtractionKind, linkOutlineKind, positioningKind, videoPreparationKind,
} from '../modules/tasks/model.js';
import type { TaskExecutor, TaskHandler, TaskResolver } from '../modules/tasks/execution.js';

interface OwnedTask {
  execute: TaskHandler;
}

export interface WorkerTaskExecutors {
  storage?: TaskExecutor;
  rag?: TaskExecutor;
  contentAssetIndex?: TaskExecutor & { executeCleanup: TaskExecutor['execute'] };
  textIngestion?: TaskExecutor;
  node?: TaskExecutor;
  asr?: OwnedTask;
  outline?: TaskExecutor;
  links?: OwnedTask;
  video?: OwnedTask;
  fileExtraction?: TaskExecutor;
  voiceprints?: OwnedTask;
  positioning?: OwnedTask;
  chat?: OwnedTask;
}

const unavailable = (code: string): TaskHandler => (attempt, task) => task.fail(attempt, code, false);
const unconfigured = (code: string): TaskHandler => async () => { throw new Error(code); };

export function workerTaskBindings(pool: pg.Pool, jobs: WorkerTaskExecutors = {}): TaskResolver {
  const outline = jobs.outline ?? new RecordingOutlineJobs(pool);
  const runOutline = outline.execute.bind(outline);
  const runRag = jobs.rag?.execute.bind(jobs.rag);
  const runVoiceprint = jobs.voiceprints?.execute.bind(jobs.voiceprints) ?? unavailable('VOICEPRINT_SERVICE_UNAVAILABLE');
  const runStorage = jobs.storage?.execute.bind(jobs.storage);
  const handlers = new Map<string, TaskHandler | undefined>([
    ['demo.digest', async (attempt, task) => {
      const { input_id, user_id, workspace_id } = attempt.task;
      const { rows: [input] } = await pool.query<{ body: string }>(
        'SELECT body FROM task_inputs WHERE id=$1 AND user_id=$2 AND workspace_id=$3', [input_id, user_id, workspace_id]);
      if (!input) return task.fail(attempt, 'INPUT_UNAVAILABLE', false);
      const body = String(input.body);
      return { digest: hash(body), bytes: Buffer.byteLength(body) };
    }],
    ['maintenance.check', async () => {
      const { rows: [row] } = await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM tasks WHERE state='failed'");
      return { digest: hash(JSON.stringify({ failedTasks: row!.n })), bytes: 0 };
    }],
    // Existing queued insight work has no live request scope. The owner can retry through the API.
    [insightKind, (attempt, task) => task.fail(attempt, 'AUTH_SESSION_EXPIRED', true)],
    [chatKind, jobs.chat?.execute.bind(jobs.chat) ?? unavailable('CHAT_WORKER_UNAVAILABLE')],
    [positioningKind, jobs.positioning?.execute.bind(jobs.positioning) ?? unavailable('AI_TEMPLATE_EXECUTOR_UNAVAILABLE')],
    [enrollmentKind, runVoiceprint],
    [voiceprintMatchKind, runVoiceprint],
    [videoPreparationKind, jobs.video?.execute.bind(jobs.video) ?? unavailable('VIDEO_WORKER_NOT_CONFIGURED')],
    [linkExtractionKind, jobs.links?.execute.bind(jobs.links) ?? unconfigured('LINK_WORKER_NOT_CONFIGURED')],
    [funAsrTaskKind, jobs.asr?.execute.bind(jobs.asr) ?? unconfigured('FUNASR_WORKER_NOT_CONFIGURED')],
    [initialOutlineKind, runOutline],
    [recordingOutlineKind, runOutline],
    [linkOutlineKind, runOutline],
    [extractOriginalKind, jobs.fileExtraction?.execute.bind(jobs.fileExtraction) ?? unavailable('FILE_EXTRACTION_NOT_CONFIGURED')],
    ['processing.node-start', jobs.node?.execute.bind(jobs.node)],
    ['text.ingest', jobs.textIngestion?.execute.bind(jobs.textIngestion)],
    ['rag.document-ingest', runRag],
    ['rag.toc-refresh', runRag],
    ['rag.document-cleanup', runRag],
    ['kb.content-asset-index', jobs.contentAssetIndex?.execute.bind(jobs.contentAssetIndex)],
    ['kb.content-asset-cleanup', jobs.contentAssetIndex?.executeCleanup.bind(jobs.contentAssetIndex)],
  ]);
  // The storage executor owns validation of the reserved storage namespace.
  return kind => handlers.get(kind) ?? (kind.startsWith('storage.') ? runStorage : undefined);
}

export type BindWorkerTasks = (pool: pg.Pool, jobs: WorkerTaskExecutors) => TaskResolver;
