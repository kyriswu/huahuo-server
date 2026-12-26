import { randomUUID } from 'node:crypto';
import { worldObjectKey } from '../external-world/ledger.js';
import { mayFetchWorldDetail } from '../external-world/discovery.js';
import { currentRuntimeConfig } from '../runtime-settings/service.js';
import type pg from 'pg';
import type { FunAsrEvent } from '../../integrations/funasr/client.js';
import { resolveTraceId } from '../../lib/trace.js';
import type { BillingService } from '../billing/service.js';
import type { AudioTranscriptionInput, ContentAssetService } from '../content-assets/service.js';
import { DomainError, transaction, type TaskScope } from '../identity/store.js';
import { wakeExternalTaskTx } from '../tasks/external-continuation.js';
import { enqueueIntent, event, funAsrTaskKind, funAsrTaskReference, hash, linkExtractionKind, newTaskMaxAttempts, terminal, type TaskRow } from '../tasks/model.js';
import { enqueueRecordingOutline } from './recording-outline.js';
import { advanceContentAssetMetadataRevision } from '../content-assets/content-cursor.js';
import { audioSpeakerNumbers, persistAudioTranscript, replaceAudioTranscriptSql, type StoredTranscript } from './transcript-data.js';
import type { SpeakerLink, VoiceprintTranscript } from '../voiceprint/association.js';
import { speakerClips } from '../voiceprint/audio-clips.js';
import { enqueueVoiceprintMatch } from '../voiceprint/match-jobs.js';
import { hasVoiceprintCandidates } from '../voiceprint/model.js';

export type ChatMediaKind = 'audio' | 'video';
type JobSource = { world_article_id?: null; link_task_id: null; chat_media_kind: null; asset_id: string; raw_revision_id: string }
  | { world_article_id?: null; link_task_id: string; chat_media_kind: null; asset_id: null; raw_revision_id: null }
  | { world_article_id?: null; link_task_id: null; chat_media_kind: ChatMediaKind; asset_id: null; raw_revision_id: null }
  | { world_article_id: string; link_task_id: null; chat_media_kind: null; asset_id: null; raw_revision_id: null };
export type FunAsrJob = JobSource & {
  task_id: string; submission_id: string; resource_id: string;
  allocation_id: string | null; ack_pool_key: string | null; base_url: string | null; remote_task_id: string | null;
  callback_url: string | null; gpu_recovered_at: Date | null;
  gpu_waiting_at: Date | null; gpu_enqueued_at: Date | null; gpu_audio_seconds: number | null;
  deadline_at: Date | null; upload_attempts: number; prior_upload_attempts: number; poll_attempts: number;
  event_id: string | null; event_hash: string | null;
  error_code: string | null; delivery: 'callback' | 'poll' | null; asset_applied: boolean; finished_at: Date | null;
  chat_audio_version: string | null; chat_audio_ready_at: Date | null;
};

export const assetInput = (job: FunAsrJob & {asset_id:string}): AudioTranscriptionInput => ({
  assetId: job.asset_id, resourceId: job.resource_id, rawRevisionId: job.raw_revision_id,
});

type MatchInput = VoiceprintTranscript & { clips: import('../voiceprint/audio-clips.js').SpeakerClip[] | null;
  offset: number; retries: number[] };
type NamedSpeakerLink = SpeakerLink & { displayName: string };

function applySpeakerMatches(transcript: StoredTranscript, matches: readonly NamedSpeakerLink[], nameSegments = true) {
  const associations = new Map(matches.map(match => [match.speakerId, match]));
  for (const speaker of transcript.speakers ?? []) {
    const match = associations.get(speaker.speakerId);
    if (match) speaker.personId = match.personId;
  }
  let named = false;
  if (nameSegments) {
    for (const segment of transcript.segments) {
      const match = segment.speakerId && associations.get(segment.speakerId);
      if (match && !segment.speakerName) {
        segment.speakerName = match.displayName;
        named = true;
      }
    }
  }
  if (named) transcript.speakerNumbers = Object.fromEntries(audioSpeakerNumbers(transcript));
  return named;
}

interface LinkTranscriptionInput { linkTaskId: string; resourceId: string }
interface ChatTranscriptionInput { taskId: string; chatMediaKind: ChatMediaKind; resourceId: string }

async function enqueueTranscription(tx: pg.PoolClient, scope: TaskScope,
  input: AudioTranscriptionInput | LinkTranscriptionInput | ChatTranscriptionInput, credits: number, billing: BillingService,
  waitForVoiceprint = false) {
  const taskId = 'chatMediaKind' in input ? input.taskId : randomUUID();
  const language = 'assetId' in input ? input.language : undefined;
  // A missing policy is the historical GPU-first behaviour. Pin CPU requests before dispatch,
  // including link children that would otherwise have no task input.
  const cpuOnly = currentRuntimeConfig()?.asrComputePolicy === 'ack-cpu';
  // Only tasks admitted by an API that understands deferred publication may stage a receipt.
  const inputId = cpuOnly || language !== undefined || scope.sessionId || waitForVoiceprint ? randomUUID() : null;
  if (inputId) await tx.query('INSERT INTO task_inputs(id,user_id,body) VALUES($1,$2,$3)',
    [inputId,scope.userId,JSON.stringify({language,sessionId:scope.sessionId,authMethod:scope.authMethod,...(cpuOnly && {asrComputePolicy:'ack-cpu'}),...(waitForVoiceprint && {waitForVoiceprint:true})})]);
  await tx.query(`INSERT INTO tasks(id,user_id,kind,queue,state,trace_id,max_attempts,external_reference,input_id)
    VALUES($1,$2,$3,'transcription','queued',$4,$5,$6,$7)`,
  [taskId, scope.userId, funAsrTaskKind, resolveTraceId(scope.traceId), newTaskMaxAttempts(), funAsrTaskReference(taskId),inputId]);
  if ('linkTaskId' in input) {
    await tx.query('INSERT INTO funasr_jobs(task_id,submission_id,resource_id,link_task_id) VALUES($1,$2,$3,$4)',
      [taskId,randomUUID(),input.resourceId,input.linkTaskId]);
    await tx.query('UPDATE link_media_parts SET asr_task_id=$3 WHERE link_task_id=$1 AND resource_id=$2',
      [input.linkTaskId,input.resourceId,taskId]);
  } else if ('chatMediaKind' in input) {
    await tx.query('INSERT INTO funasr_jobs(task_id,submission_id,resource_id,chat_media_kind) VALUES($1,$2,$3,$4)',
      [taskId,randomUUID(),input.resourceId,input.chatMediaKind]);
  } else {
    await tx.query('INSERT INTO funasr_jobs(task_id,submission_id,asset_id,resource_id,raw_revision_id) VALUES($1,$2,$3,$4,$5)',
      [taskId,randomUUID(),input.assetId,input.resourceId,input.rawRevisionId]);
  }
  if (credits > 0) {
    if (billing.config.billingMode === 'disabled') throw new DomainError(503,'BILLING_NOT_CONFIGURED');
    const reservation = await billing.reserveCreditsTx(tx, { userId: scope.userId, taskId,
      reservationKey: `funasr:${taskId}`, requestedCredits: BigInt(credits), ttlMs: 86_400_000 });
    await tx.query('UPDATE tasks SET reservation_id=$2 WHERE id=$1', [taskId, reservation.reservationId]);
  }
  await enqueueIntent(tx, taskId);
  await event(tx, taskId);
  return taskId;
}

export function transcriptionQueue(credits: number, billing: BillingService, waitForVoiceprint = billing.config.role === 'api-server') {
  return { async enqueue(tx: pg.PoolClient, scope: TaskScope, input: AudioTranscriptionInput) {
    await enqueueTranscription(tx,scope,input,credits,billing,waitForVoiceprint);
  } };
}

export function enqueueChatTranscription(tx: pg.PoolClient, scope: TaskScope,
  input: ChatTranscriptionInput, credits: number, billing: BillingService) {
  return enqueueTranscription(tx,scope,input,credits,billing);
}

/** The parent holds its task lock. Serialize admission on the published WAV, including credit reservation and Outbox. */
export async function enqueueLinkTranscription(tx: pg.PoolClient, scope: TaskScope,
  input: LinkTranscriptionInput, credits: number, billing: BillingService, waitForVoiceprint = false): Promise<string> {
  const part = (await tx.query<{asr_task_id:string|null}>(`SELECT p.asr_task_id
    FROM link_media_parts p JOIN tasks parent ON parent.id=p.link_task_id
    JOIN users u ON u.id=parent.user_id AND u.status='active' AND u.deleted_at IS NULL
    WHERE parent.id=$1 AND p.resource_id=$2 AND parent.user_id=$3 AND parent.kind=$4
      AND parent.state='running' AND parent.cancel_requested_at IS NULL AND p.output_version IS NOT NULL
    FOR UPDATE OF p`,[input.linkTaskId,input.resourceId,scope.userId,linkExtractionKind])).rows[0];
  if (!part) throw new DomainError(409,'LINK_MEDIA_SOURCE_CHANGED');
  if (part.asr_task_id) {
    const previous = await tx.query(`SELECT 1 FROM funasr_jobs j JOIN tasks child ON child.id=j.task_id
      WHERE j.task_id=$1 AND j.link_task_id=$2 AND j.resource_id=$3 AND child.user_id=$4 AND child.kind=$5`,
    [part.asr_task_id,input.linkTaskId,input.resourceId,scope.userId,funAsrTaskKind]);
    if (!previous.rowCount) throw new DomainError(409,'LINK_MEDIA_SOURCE_CHANGED');
    return part.asr_task_id;
  }
  return enqueueTranscription(tx,scope,input,credits,billing,waitForVoiceprint);
}

interface AudioResource {
  object_key: string; object_version: string; mime_type: string; size_bytes: string; file_name: string;
  duration_ms?: unknown; generated_pcm?: boolean;
}

export class FunAsrStore {
  constructor(private readonly pool: pg.Pool, readonly assets: ContentAssetService, private readonly voiceprintConsentVersion?: string) {}

  async cpuOnly(tx: pg.PoolClient, task: TaskRow): Promise<boolean> {
    if (!task.input_id) return false;
    const { rows: [input] } = await tx.query<{body:string}>(
      'SELECT body FROM task_inputs WHERE id=$1 AND user_id=$2 AND workspace_id IS NULL', [task.input_id, task.user_id]);
    if (!input) throw new Error('FUNASR_TASK_INPUT_MISSING');
    return (JSON.parse(input.body) as { asrComputePolicy?: string }).asrComputePolicy === 'ack-cpu';
  }

  async forTask(tx: pg.PoolClient, id: string) {
    const job = (await tx.query<FunAsrJob & { has_transcript: boolean; poll_wait_ms: number; database_now: Date; gpu_accepted_at: Date | null }>(`SELECT task_id,submission_id,asset_id,resource_id,raw_revision_id,link_task_id,
      world_article_id,chat_media_kind,chat_audio_version,chat_audio_ready_at,
      allocation_id,ack_pool_key,base_url,remote_task_id,callback_url,gpu_recovered_at,gpu_waiting_at,gpu_enqueued_at,gpu_audio_seconds,
      deadline_at,gpu_accepted_at,clock_timestamp() AS database_now,
      greatest(0,extract(epoch FROM poll_at-clock_timestamp())*1000)::int AS poll_wait_ms,
      upload_attempts,prior_upload_attempts,poll_attempts,event_id,event_hash,
      (transcript IS NOT NULL OR (world_article_id IS NOT NULL AND error_code IS NOT DISTINCT FROM 'FUNASR_NO_SPEECH') OR (chat_media_kind IS NOT NULL AND EXISTS (
        SELECT 1 FROM chat_attachment_contents c WHERE c.task_id=funasr_jobs.task_id AND c.content_text IS NOT NULL
      ))) AS has_transcript,
      error_code,delivery,asset_applied,finished_at
      FROM funasr_jobs WHERE task_id=$1 FOR UPDATE`, [id])).rows[0];
    if (!job) throw new Error('FUNASR_JOB_MISSING');
    return job;
  }

  async isCurrent(tx: pg.PoolClient, userId: string, job: FunAsrJob) {
    if (job.world_article_id) return mayFetchWorldDetail(tx,Number(job.world_article_id));
    if (job.asset_id !== null) return this.assets.isAudioTranscriptionCurrent(tx,userId,assetInput(job));
    if (job.chat_media_kind !== null) {
      const active = await tx.query(`SELECT 1 FROM chat_attachment_contents c
        JOIN resources r USING(user_id,resource_id,object_version)
        JOIN users u ON u.id=c.user_id AND u.status='active' AND u.deleted_at IS NULL
        WHERE c.user_id=$1 AND c.resource_id=$2 AND c.task_id=$3 AND r.status='ready'`,
      [userId,job.resource_id,job.task_id]);
      return Boolean(active.rowCount);
    }
    const part = await tx.query(`SELECT 1 FROM link_media_parts p JOIN tasks parent ON parent.id=p.link_task_id
      JOIN users u ON u.id=parent.user_id AND u.status='active' AND u.deleted_at IS NULL
      WHERE p.link_task_id=$1 AND p.resource_id=$2 AND p.asr_task_id=$3 AND parent.user_id=$4 AND parent.kind=$5
        AND parent.cancel_requested_at IS NULL AND parent.state NOT IN ('cancelled','failed','succeeded')`,
    [job.link_task_id,job.resource_id,job.task_id,userId,linkExtractionKind]);
    return Boolean(part.rowCount);
  }

  async audioSource(tx: pg.PoolClient, user: string, job: FunAsrJob, driver: string, bucket: string | undefined, estimate = false) {
    if (job.world_article_id) {
      if (driver!=='aliyun-oss' || !bucket) return;
      const {rows:[source]} = await tx.query<{object_version:string;size_bytes:string}>(`
        SELECT object_version,size_bytes FROM world_asr_parts
        WHERE article_id=$1 AND task_id=$2 AND object_id=$3 AND bucket=$4 AND ready_at IS NOT NULL`,
      [job.world_article_id,job.task_id,job.resource_id,bucket]);
      return source && {...source,object_key:worldObjectKey(job.resource_id),file_name:'audio.wav',
        mime_type:'audio/wav',generated_pcm:true};
    }
    if (job.chat_media_kind === 'video') {
      return (await tx.query<AudioResource>(`SELECT task_id::text AS object_key,chat_audio_version AS object_version,
        chat_audio_bytes AS size_bytes,'audio/wav' AS mime_type,'audio.wav' AS file_name,true AS generated_pcm
        FROM funasr_jobs WHERE task_id=$1 AND chat_audio_version IS NOT NULL`, [job.task_id])).rows[0];
    }
    if (job.link_task_id === null) {
      return (await tx.query<AudioResource>(`SELECT object_key,object_version,mime_type,size_bytes,file_name
        ${estimate ? `,meta->'durationMs' AS duration_ms,EXISTS (SELECT 1 FROM video_transcription_jobs v
          WHERE v.audio_resource_id=resources.resource_id AND v.output_version=resources.object_version) AS generated_pcm` : ''}
        FROM resources
        WHERE resource_id=$1 AND user_id=$2 AND status='ready' AND storage_driver=$3
          AND storage_bucket IS NOT DISTINCT FROM $4`, [job.resource_id,user,driver,bucket ?? null])).rows[0];
    }
    if (driver !== 'aliyun-oss' || !bucket) return;
    return (await tx.query<AudioResource>(`SELECT p.resource_id::text AS object_key,p.output_version AS object_version,
      p.output_bytes AS size_bytes,'audio/wav' AS mime_type,'audio.wav' AS file_name,true AS generated_pcm
      FROM link_media_parts p JOIN tasks parent ON parent.id=p.link_task_id
      WHERE p.link_task_id=$1 AND p.resource_id=$2 AND p.asr_task_id=$3 AND parent.user_id=$4 AND parent.kind=$5
        AND p.output_bucket=$6 AND p.output_version IS NOT NULL AND p.output_bytes>0`,
    [job.link_task_id,job.resource_id,job.task_id,user,linkExtractionKind,bucket])).rows[0];
  }

  async voiceprintInput(tx: pg.PoolClient, userId: string, job: FunAsrJob) {
    if (job.world_article_id || job.chat_media_kind !== null) return null;
    if (job.link_task_id !== null) {
      // Link audio can outlive ASR. A succeeded import must still belong to an active asset.
      const parent = await tx.query(`
        SELECT 1 FROM tasks t JOIN link_media_parts p ON p.link_task_id=t.id
        WHERE t.id=$1 AND t.user_id=$2 AND t.kind=$3 AND t.cancel_requested_at IS NULL
          AND p.resource_id=$4 AND p.asr_task_id=$5
          AND (t.state NOT IN ('failed','cancelled','succeeded') OR (t.state='succeeded' AND EXISTS (
            SELECT 1 FROM content_jobs c JOIN content_assets a ON a.content_asset_id=c.content_asset_id
            WHERE c.task_id=t.id AND c.operation='import' AND a.user_id=t.user_id AND a.state='active'
          )))`, [job.link_task_id,userId,linkExtractionKind,job.resource_id,job.task_id]);
      if (!parent.rowCount) return;
    }
    if (job.asset_id !== null && !job.asset_applied && !await this.isCurrent(tx, userId, job)) return;
    const { rows: [result] } = await tx.query<MatchInput>(`
      SELECT (j.transcript->>'durationSeconds')::double precision AS "durationSeconds",
        CASE WHEN j.voiceprint_clips IS NULL THEN j.transcript->'segments' END AS segments,
        j.voiceprint_clips AS clips,j.voiceprint_match_offset AS offset,j.voiceprint_retry_offsets AS retries
      FROM funasr_jobs j JOIN users u ON u.id=$3 AND u.status='active' AND u.deleted_at IS NULL
      JOIN account_memberships membership ON membership.user_id=u.id AND membership.voiceprint_enabled
      WHERE j.task_id=$1 AND j.event_id=$2 AND j.transcript IS NOT NULL
        AND (j.link_task_id IS NOT NULL OR NOT j.asset_applied OR EXISTS (
          SELECT 1 FROM content_asset_audio_transcripts tr JOIN content_assets a ON a.content_asset_id=tr.content_asset_id
          WHERE tr.transcription_id=j.task_id AND tr.resource_id=j.resource_id AND tr.content_asset_id=j.asset_id
            AND a.state='active' AND a.processing_status='ready' AND a.user_id=u.id
        ))`, [job.task_id, job.event_id, userId]);
    return result;
  }

  async associateSpeakers(tx: pg.PoolClient, userId: string, job: FunAsrJob, matches: readonly NamedSpeakerLink[]) {
    if (!matches.length || typeof job.world_article_id==='string' || job.chat_media_kind !== null) return;
    if (job.link_task_id !== null) {
      await tx.query(`UPDATE funasr_jobs SET speaker_links=coalesce(speaker_links,'[]'::jsonb)||$3::jsonb
        WHERE task_id=$1 AND event_id=$2 AND EXISTS (
          SELECT 1 FROM tasks t WHERE t.id=funasr_jobs.link_task_id AND t.user_id=$4 AND t.cancel_requested_at IS NULL
            AND t.state NOT IN ('cancelled','failed')
            AND (t.state<>'succeeded' OR EXISTS (
              SELECT 1 FROM content_jobs c JOIN content_assets a ON a.content_asset_id=c.content_asset_id
              WHERE c.task_id=t.id AND c.operation='import' AND a.user_id=t.user_id AND a.state='active'
            ))
        )`,
        [job.task_id, job.event_id, JSON.stringify(matches.map(({ speakerId, personId }) => ({ speakerId, personId }))), userId]);
      return;
    }
    if (!job.asset_applied) {
      if (await this.isCurrent(tx, userId, job)) await tx.query(`UPDATE funasr_jobs
        SET speaker_links=coalesce(speaker_links,'[]'::jsonb)||$3::jsonb WHERE task_id=$1 AND event_id=$2`,
      [job.task_id, job.event_id, JSON.stringify(matches)]);
      return;
    }
    // An already published transcript may still have matching work from the previous version.
    const { rows: [result] } = await tx.query<{
      transcript: StoredTranscript; asset_kind: string; content_asset_revision: string; content_asset_revision_id: string;
    }>(`
      SELECT tr.transcript,a.asset_kind,a.content_asset_revision,a.content_asset_revision_id FROM content_assets a
      JOIN content_asset_audio_transcripts tr ON tr.content_asset_id=a.content_asset_id
      JOIN users u ON u.id=a.user_id AND u.status='active' AND u.deleted_at IS NULL
      WHERE a.content_asset_id=$1 AND a.user_id=$2 AND a.state='active' AND a.processing_status='ready'
        AND tr.transcription_id=$3 AND tr.resource_id=$4 FOR UPDATE OF a,tr`, [job.asset_id, userId, job.task_id, job.resource_id]);
    if (!result?.transcript.speakers) return;
    const { transcript } = result;
    const named = applySpeakerMatches(transcript, matches, result.asset_kind === 'audio');
    await tx.query(`UPDATE content_asset_audio_transcripts SET transcript=$4::jsonb
      WHERE content_asset_id=$1 AND transcription_id=$2 AND resource_id=$3`,
    [job.asset_id, job.task_id, job.resource_id, JSON.stringify(transcript)]);
    if (named) await advanceContentAssetMetadataRevision(tx, userId, job.asset_id, result);
  }

  private async taskScope(tx: pg.PoolClient, task: TaskRow): Promise<TaskScope & {waitForVoiceprint?: boolean}> {
    const scope: TaskScope = {userId:task.user_id!,traceId:task.trace_id};
    if (!task.input_id) return scope;
    const {rows:[input]} = await tx.query<{body:string}>(
      'SELECT body FROM task_inputs WHERE id=$1 AND user_id=$2 AND workspace_id IS NULL',[task.input_id,scope.userId]);
    if (!input) return scope;
    const {sessionId,authMethod,waitForVoiceprint} = JSON.parse(input.body) as Partial<TaskScope> & {waitForVoiceprint?: boolean};
    return {...scope,sessionId,authMethod,waitForVoiceprint};
  }

  private async enqueueRecorderOutline(tx: pg.PoolClient, scope: TaskScope, assetId: string) {
    const source = (await tx.query<{ revision: string }>(`SELECT p.part_revision_id AS revision
      FROM content_assets a JOIN content_asset_parts p ON p.content_asset_id=a.content_asset_id AND p.part='raw'
      WHERE a.content_asset_id=$1 AND a.user_id=$2 AND a.source_kind='recorder_card'`,[assetId,scope.userId])).rows[0];
    if (source) await enqueueRecordingOutline(tx,scope,assetId,source.revision);
  }

  /** The caller has locked the ASR and matching tasks and settled the matching round. */
  async publishVoiceprintTranscript(tx: pg.PoolClient, task: TaskRow, job: FunAsrJob & {asset_id: string}) {
    const { rows: [saved] } = await tx.query<{ transcript: StoredTranscript; speaker_links: NamedSpeakerLink[] | null }>(`
      SELECT transcript,speaker_links FROM funasr_jobs WHERE task_id=$1 AND NOT asset_applied AND transcript IS NOT NULL`, [job.task_id]);
    if (!saved) return false;
    const { transcript } = saved;
    const scope = await this.taskScope(tx, task);
    if (!await this.assets.finishAudioTranscription(tx, scope, {...assetInput(job), text: transcript.text})) return false;
    // Only the confirmed matches from this round may supply identities; keep the raw receipt intact.
    transcript.speakers = transcript.speakers?.map(({speakerId}) => ({speakerId}));
    applySpeakerMatches(transcript, saved.speaker_links ?? []);
    await persistAudioTranscript(tx, {assetId:job.asset_id,resourceId:job.resource_id,transcriptionId:job.task_id,transcript});
    await tx.query('UPDATE funasr_jobs SET asset_applied=true WHERE task_id=$1', [job.task_id]);
    await this.enqueueRecorderOutline(tx,scope,job.asset_id);
    return true;
  }

  async receive(submissionId: string, receipt: FunAsrEvent) {
    return transaction(this.pool, async tx => {
      const task = (await tx.query<TaskRow>(`SELECT t.* FROM tasks t JOIN funasr_jobs j ON j.task_id=t.id
        WHERE j.submission_id=$1 AND t.kind=$2 FOR UPDATE OF t`, [submissionId, funAsrTaskKind])).rows[0];
      if (!task) throw new DomainError(404, 'FUNASR_CALLBACK_NOT_FOUND');
      const job = await this.forTask(tx, task.id);
      if (job.submission_id !== submissionId) throw new DomainError(404, 'FUNASR_CALLBACK_NOT_FOUND');
      // ACK CPU replays an uncertain POST after process loss. Wait for the
      // current process's receipt to fence an old callback racing the new 202.
      if (job.ack_pool_key && !job.remote_task_id) throw new DomainError(409, 'FUNASR_CALLBACK_AWAITING_SUBMISSION');
      if (await this.record(tx, task, job, receipt, 'callback')) await wakeExternalTaskTx(tx, task);
    });
  }

  async record(tx: pg.PoolClient, task: TaskRow, job: FunAsrJob & { has_transcript: boolean }, receipt: FunAsrEvent,
    delivery: 'callback' | 'poll') {
    if (!job.base_url || !job.deadline_at || !job.upload_attempts || (job.remote_task_id && job.remote_task_id !== receipt.taskId)) {
      throw new DomainError(409, 'FUNASR_CALLBACK_TASK_CONFLICT');
    }
    // Preserve the normalized receipt hash used by workers before language and speaker metadata were stored.
    const digest = hash(JSON.stringify(receipt.status === 'succeeded' ? {
      ...receipt,
      result: {
        text: receipt.result.text, durationSeconds: receipt.result.durationSeconds,
        processingSeconds: receipt.result.processingSeconds, segments: receipt.result.segments,
      },
    } : receipt));
    if (job.event_id) {
      if (job.event_id !== receipt.eventId || job.event_hash !== digest) throw new DomainError(409, 'FUNASR_CALLBACK_EVENT_CONFLICT');
      return false;
    }
    if (job.finished_at || terminal(task.state)) {
      // Confirm delivery for an abandoned recording result so the provider can free its slot.
      // Only the original remote task can use this path. No asset, receipt or billing writes follow.
      if (delivery === 'callback' && job.finished_at && task.state === 'failed' && task.external_state === 'none'
        && job.remote_task_id === receipt.taskId && job.asset_id !== null && !job.has_transcript && !job.asset_applied) {
        const recorder = await tx.query(`SELECT 1 FROM content_assets
          WHERE content_asset_id=$1 AND user_id=$2 AND source_kind='recorder_card'`, [job.asset_id,task.user_id]);
        if (recorder.rowCount) return false;
      }
      throw new DomainError(409, 'FUNASR_CALLBACK_TASK_CLOSED');
    }
    const transcript = receipt.status === 'succeeded' && receipt.result.text.trim() ? receipt.result : null;
    const error = receipt.status === 'failed' ? 'FUNASR_TRANSCRIPTION_FAILED' : transcript ? null : 'FUNASR_NO_SPEECH';
    const milliseconds = (seconds: number | undefined) => {
      const rounded = Math.round((seconds ?? NaN) * 1000);
      return Number.isSafeInteger(rounded) && rounded >= 0 ? rounded : null;
    };
    if (typeof job.world_article_id==='string') {
      // Retain only article text. A successful silent part is a valid receipt.
      await tx.query(`UPDATE funasr_jobs SET remote_task_id=$2,event_id=$3,event_hash=$4,delivery=$5,
        error_code=$6,transcript=$7,receipt_audio_ms=$8,receipt_processing_ms=$9 WHERE task_id=$1`,
      [job.task_id,receipt.taskId,receipt.eventId,digest,delivery,error,transcript ? {text:transcript.text} : null,
        milliseconds(receipt.result?.durationSeconds),milliseconds(receipt.result?.processingSeconds)]);
      return true;
    }
    const cancelled = Boolean(task.cancel_requested_at);
    if (job.chat_media_kind !== null) {
      const applied = !cancelled && await this.isCurrent(tx, task.user_id!, job);
      if (applied && transcript) await tx.query(`UPDATE chat_attachment_contents SET content_text=$2
        WHERE task_id=$1`, [task.id, transcript.text]);
      await tx.query(`UPDATE funasr_jobs SET remote_task_id=$2,event_id=$3,event_hash=$4,delivery=$5,error_code=$6,
          segment_count=$7,receipt_audio_ms=$8,receipt_processing_ms=$9
        WHERE task_id=$1`, [job.task_id, receipt.taskId, receipt.eventId, digest, delivery,
        applied ? error : 'FUNASR_ASSET_SUPERSEDED', transcript?.segments.length ?? null,
        milliseconds(receipt.result?.durationSeconds), milliseconds(receipt.result?.processingSeconds)]);
      return true;
    }
    const scope = await this.taskScope(tx, task);
    const clips = scope.waitForVoiceprint === true && !cancelled && transcript && this.voiceprintConsentVersion
      && await hasVoiceprintCandidates(tx, scope.userId, this.voiceprintConsentVersion)
      ? speakerClips(transcript.segments, transcript.durationSeconds) : [];
    const currentLink = job.link_task_id !== null && await this.isCurrent(tx,scope.userId,job);
    const awaitingVoiceprints = clips.length > 0
      && (job.link_task_id !== null ? currentLink : await this.isCurrent(tx,scope.userId,job))
      && await enqueueVoiceprintMatch(tx, task);
    const applied = job.link_task_id !== null ? currentLink : awaitingVoiceprints
      || await this.assets.finishAudioTranscription(tx, scope,
        { ...assetInput(job), text: cancelled ? null : transcript?.text ?? null });
    const saved = applied && !cancelled ? transcript : null;
    const receiptError = job.link_task_id !== null && (!applied || cancelled) ? 'FUNASR_ASSET_SUPERSEDED' : error;
    // Send the large JSON once. The original receipt and the editable asset must remain independent.
    const speakerIds = saved?.speakers.map(speaker => speaker.speakerId) ?? [];
    const hideIdentities = this.voiceprintConsentVersion && saved?.speakers.some(speaker => speaker.personId || speaker.displayName);
    await tx.query(`WITH receipt AS (
      UPDATE funasr_jobs SET remote_task_id=$2,event_id=$3,event_hash=$4,delivery=$5,
        transcript=$6,error_code=$7,asset_applied=$8,segment_count=$9,speaker_ids=$10,
        receipt_audio_ms=$12,receipt_processing_ms=$13,voiceprint_clips=$14 WHERE task_id=$1
      RETURNING task_id,asset_id,resource_id,segment_count,transcript
    )
    INSERT INTO content_asset_audio_transcripts(content_asset_id,resource_id,transcription_id,segment_count,content_revision,transcript)
    SELECT asset_id,resource_id,task_id,segment_count,0,
      CASE WHEN $11::jsonb IS NULL THEN transcript ELSE jsonb_set(transcript,'{speakers}',$11) END
    FROM receipt WHERE asset_id IS NOT NULL AND transcript IS NOT NULL AND $8::boolean
    ${replaceAudioTranscriptSql}`,
    [job.task_id, receipt.taskId, receipt.eventId, digest, delivery,
      saved ? JSON.stringify(saved) : null, receiptError, job.link_task_id === null && applied && !awaitingVoiceprints, saved?.segments.length ?? null,
      speakerIds, hideIdentities ? JSON.stringify(speakerIds.map(speakerId => ({ speakerId }))) : null,
      milliseconds(receipt.result?.durationSeconds), milliseconds(receipt.result?.processingSeconds),
      awaitingVoiceprints ? JSON.stringify(clips) : null]);
    if (saved && job.link_task_id === null && !awaitingVoiceprints) await this.enqueueRecorderOutline(tx,scope,job.asset_id);
    return true;
  }
}
