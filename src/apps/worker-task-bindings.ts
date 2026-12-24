import { applyTitleFailure } from '../modules/content-assets/title-jobs.js';
import type pg from 'pg';
import { recordingOutlineKind } from '../modules/funasr/recording-status.js';
import { applyOutlineFailure, RecordingOutlineJobs } from '../modules/funasr/recording-outline.js';
import { applyPositioningFailure } from '../modules/basic-positioning/jobs.js';
import { failInsightAttempt } from '../modules/content-assets/insight-jobs.js';
import { withParserContinuation } from '../modules/ingestion/parser-task-continuation.js';
import type { ManagedDocumentExtractor } from '../modules/ingestion/document-extraction.js';
import { parkVoiceprintRetry } from '../modules/voiceprint/task-dispatch.js';
import { chatAttachmentKind, chatKind } from '../modules/chat/model.js';
import { enrollmentKind, voiceprintMatchKind } from '../modules/voiceprint/model.js';
import {
  extractOriginalKind, fileDocumentParseKind, funAsrTaskKind, hash, initialOutlineKind, insightKind,
  linkExtractionKind, linkOutlineKind, positioningKind, videoPreparationKind, titleGenerationKind,
} from '../modules/tasks/model.js';
import { workerDeliveryPolicy } from './task-workflows.js';
import type { WorkerDeliveryPolicy } from '../modules/tasks/delivery-policy.js';
import type { ExternalTaskExecutor, TaskBinding, TaskExecutor, TaskHandler, TaskResolver } from '../modules/tasks/execution.js';

interface OwnedTask {
  execute: TaskHandler;
}

interface ParserTask extends OwnedTask {
  extractor?: Pick<ManagedDocumentExtractor, 'stopBusiness'>;
}

export interface WorkerTaskExecutors {
  storage?: TaskExecutor;
  rag?: ParserTask;
  contentAssetIndex?: TaskExecutor & { executeCleanup: TaskExecutor['execute'] };
  textIngestion?: ParserTask;
  node?: TaskExecutor;
  asr?: ExternalTaskExecutor;
  outline?: TaskExecutor;
  title?: TaskExecutor;
  links?: OwnedTask;
  video?: OwnedTask;
  fileExtraction?: ParserTask;
  voiceprints?: OwnedTask;
  positioning?: OwnedTask;
  chat?: ParserTask;
  chatAttachments?: ParserTask;
}

const unavailable = (code: string): TaskHandler => (attempt, task) => task.fail(attempt, code, false);
const unconfigured = (code: string): TaskHandler => async () => { throw new Error(code); };

function parserTask(executor?: ParserTask, fallback?: TaskHandler): TaskBinding {
  const extractor = executor?.extractor;
  return {
    run: executor ? withParserContinuation(executor.execute.bind(executor),extractor) : fallback,
    fail: extractor && ((attempt,code,retryable,engine) => extractor.stopBusiness(attempt,engine,{code,retryable})),
  };
}

export function workerTaskBindings(pool: pg.Pool, jobs: WorkerTaskExecutors = {}): TaskResolver {
  const outline = jobs.outline ?? new RecordingOutlineJobs(pool);
  const boundOutline = { run: outline.execute.bind(outline), afterFailedAttempt: applyOutlineFailure };
  const runRag = jobs.rag && withParserContinuation(jobs.rag.execute.bind(jobs.rag));
  const failAsr = jobs.asr?.fail?.bind(jobs.asr);
  const runVoiceprint = jobs.voiceprints?.execute.bind(jobs.voiceprints) ?? unavailable('VOICEPRINT_SERVICE_UNAVAILABLE');
  const storage = { run: jobs.storage?.execute.bind(jobs.storage) };
  const handlers = new Map<string, TaskBinding>([
    ['demo.digest', { run: async (attempt, task) => {
      const { input_id, user_id, workspace_id } = attempt.task;
      const { rows: [input] } = await pool.query<{ body: string }>(
        'SELECT body FROM task_inputs WHERE id=$1 AND user_id=$2 AND workspace_id=$3', [input_id, user_id, workspace_id]);
      if (!input) return task.fail(attempt, 'INPUT_UNAVAILABLE', false);
      const body = String(input.body);
      return { digest: hash(body), bytes: Buffer.byteLength(body) };
    } }],
    // Existing queued insight work has no live request scope. The owner can retry through the API.
    [insightKind, {
      run: (attempt, task) => task.fail(attempt, 'AUTH_SESSION_EXPIRED', true),
      fail: (attempt, code, retryable, task) =>
        task.recordOwnedFailure(attempt, (tx, row) => failInsightAttempt(tx, row, code, retryable)),
    }],
    [chatKind, parserTask(jobs.chat,unavailable('CHAT_WORKER_UNAVAILABLE'))],
    [chatAttachmentKind, parserTask(jobs.chatAttachments,unavailable('CHAT_ATTACHMENT_WORKER_UNAVAILABLE'))],
    [positioningKind, { run: jobs.positioning?.execute.bind(jobs.positioning) ?? unavailable('AI_TEMPLATE_EXECUTOR_UNAVAILABLE'),
      afterFailedAttempt: applyPositioningFailure }],
    [enrollmentKind, { run: runVoiceprint }],
    [voiceprintMatchKind, { run: runVoiceprint, afterFailedAttempt: parkVoiceprintRetry }],
    [videoPreparationKind, { run: jobs.video?.execute.bind(jobs.video) ?? unavailable('VIDEO_WORKER_NOT_CONFIGURED') }],
    [linkExtractionKind, { run: jobs.links?.execute.bind(jobs.links) ?? unconfigured('LINK_WORKER_NOT_CONFIGURED') }],
    [funAsrTaskKind, { run: jobs.asr?.execute.bind(jobs.asr) ?? unconfigured('FUNASR_WORKER_NOT_CONFIGURED'),
      fail: failAsr && ((attempt,code,retryable) => failAsr(attempt,code,retryable)) }],
    [titleGenerationKind, { run: jobs.title?.execute.bind(jobs.title) ?? unavailable('AI_TEMPLATE_EXECUTOR_UNAVAILABLE'), afterFailedAttempt: applyTitleFailure }],
    [initialOutlineKind, boundOutline],
    [recordingOutlineKind, boundOutline],
    [linkOutlineKind, boundOutline],
    [extractOriginalKind, parserTask(jobs.fileExtraction,unavailable('FILE_EXTRACTION_NOT_CONFIGURED'))],
    [fileDocumentParseKind, parserTask(jobs.fileExtraction,unavailable('FILE_EXTRACTION_NOT_CONFIGURED'))],
    ['processing.node-start', { run: jobs.node && withParserContinuation(jobs.node.execute.bind(jobs.node)) }],
    ['text.ingest', parserTask(jobs.textIngestion)],
    ['rag.document-ingest', parserTask(jobs.rag)],
    ['rag.toc-refresh', { run: runRag }],
    ['rag.document-cleanup', { run: runRag }],
    ['kb.content-asset-index', { run: jobs.contentAssetIndex?.execute.bind(jobs.contentAssetIndex) }],
    ['kb.content-asset-cleanup', { run: jobs.contentAssetIndex?.executeCleanup.bind(jobs.contentAssetIndex) }],
  ]);
  // The storage executor owns validation of the reserved storage namespace.
  return kind => handlers.get(kind) ?? (kind.startsWith('storage.') ? storage : undefined);
}

export type BindWorkerTasks = (pool: pg.Pool, jobs: WorkerTaskExecutors) => {
  resolveTask: TaskResolver;
  delivery: WorkerDeliveryPolicy;
};

export const bindWorkerTasks: BindWorkerTasks = (pool, jobs) => ({
  resolveTask: workerTaskBindings(pool,jobs), delivery: workerDeliveryPolicy(Boolean(jobs.asr),true),
});
