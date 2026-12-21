import type pg from 'pg';
import { publishAppEvent } from '../app-events/publish.js';
import { recordingOutlineKind } from '../funasr/recording-status.js';
import { extractOriginalKind, fileDocumentParseKind, funAsrTaskKind, initialOutlineKind,
  insightKind, linkExtractionKind, linkOutlineKind, videoPreparationKind, type TaskRow } from '../tasks/model.js';

// Some terminal outcomes change displayed progress without writing a new asset revision.
// Opt in here only when the asset UI actually presents the result of the job.
const visibleJobs = new Set([extractOriginalKind, fileDocumentParseKind, funAsrTaskKind,
  initialOutlineKind, insightKind, linkExtractionKind, linkOutlineKind, recordingOutlineKind, videoPreparationKind]);

export async function publishAssetTaskChange(tx:pg.PoolClient, task:Pick<TaskRow,'kind'|'user_id'>) {
  if (task.user_id && visibleJobs.has(task.kind)) await publishAppEvent(tx,task.user_id,'assets.changed');
}
