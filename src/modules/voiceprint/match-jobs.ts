import { yieldVoiceprint } from './task-dispatch.js';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { DomainError } from '../../lib/domain-error.js';
import { voiceprintRetry } from './recovery.js';
import type { FunAsrStore } from '../funasr/store.js';
import { transaction } from '../identity/store.js';
import type { StoragePort } from '../storage/port.js';
import type { Attempt } from '../tasks/execution.js';
import type { TaskEngine } from '../tasks/engine.js';
import { lockOwnedAttemptTx } from '../tasks/lifecycle.js';
import { enqueueIntent, event, funAsrTaskKind, hash, newTaskMaxAttempts, type TaskRow } from '../tasks/model.js';
import type { VoiceprintAssociation } from './association.js';
import { speakerClips } from './audio-clips.js';
import { voiceprintEnabled, voiceprintMatchKind, voiceprintMatchTimeLeft } from './model.js';

/** Admitted in the ASR receipt transaction. The source task stays open until matching settles. */
export async function enqueueVoiceprintMatch(tx: pg.PoolClient, asr: TaskRow) {
  if (!asr.user_id || !await voiceprintEnabled(tx, asr.user_id)) return false;
  const match = await tx.query<{ id: string }>(`INSERT INTO tasks(id,user_id,kind,queue,state,trace_id,max_attempts,external_reference)
    VALUES($1,$2,$3,'voiceprint','waiting_external',$4,$5,$6)
    ON CONFLICT (external_reference) WHERE kind='voiceprint.match-transcript' DO NOTHING RETURNING id`,
  [randomUUID(), asr.user_id, voiceprintMatchKind, asr.trace_id, newTaskMaxAttempts(), asr.id]);
  const task = match.rows[0];
  if (task) {
    await enqueueIntent(tx, task.id);
    await event(tx, task.id);
  }
  return Boolean(task);
}

export class VoiceprintMatchJobs {
  constructor(private readonly pool: pg.Pool, private readonly store: FunAsrStore,
    private readonly storage: StoragePort, private readonly driver: string, private readonly bucket: string | undefined,
    private readonly association?: VoiceprintAssociation) {}

  async execute(attempt: Attempt, engine: Pick<TaskEngine, 'fail' | 'finish' | 'runTransaction'>) {
    const { user_id: userId, external_reference: asrId } = attempt.task;
    const association = this.association;
    const finish = (apply?: (tx: pg.PoolClient) => Promise<void>) =>
      engine.finish(attempt, hash(attempt.task.id), 0, apply);
    if (!userId || !asrId) return engine.fail(attempt, 'VOICEPRINT_INPUT_UNAVAILABLE', false);
    if (!association) return yieldVoiceprint(engine, attempt, 30_000, undefined, 'VOICEPRINT_WORKER_UNAVAILABLE');

    let deferSpeaker: ((tx: pg.PoolClient) => Promise<void>) | undefined;
    let hasFreshSpeakers = false;
    let deadline: AbortSignal | undefined;
    try {
      const work = await transaction(this.pool, async tx => {
        const owned = await lockOwnedAttemptTx(tx, attempt);
        if (!owned) return;
        const job = await this.store.forTask(tx, asrId);
        const source = await tx.query(`SELECT 1 FROM tasks WHERE id=$1 AND user_id=$2 AND kind=$3
          AND state NOT IN ('failed','cancelled') AND cancel_requested_at IS NULL`, [asrId,userId,funAsrTaskKind]);
        if (!source.rowCount || !job.event_id || !job.has_transcript) throw new DomainError(404, 'VOICEPRINT_INPUT_UNAVAILABLE');
        const timeLeft = voiceprintMatchTimeLeft(owned.created_at, job.database_now);
        if (!timeLeft) throw new DomainError(409, 'VOICEPRINT_MATCH_TIMEOUT');
        const transcript = await this.store.voiceprintInput(tx, userId, job);
        if (!transcript) return;
        const resource = await this.store.audioSource(tx, userId, job, this.driver, this.bucket);
        if (!resource) throw new DomainError(503, 'VOICEPRINT_AUDIO_UNAVAILABLE');
        const clips = transcript.clips ?? speakerClips(transcript.segments, transcript.durationSeconds);
        if (!transcript.clips) await tx.query('UPDATE funasr_jobs SET voiceprint_clips=$2 WHERE task_id=$1',
          [asrId, JSON.stringify(clips)]);
        return { job, resource, clips, offset: transcript.offset, retries: transcript.retries, timeLeft };
      });
      if (attempt.signal?.aborted) return false;
      if (!work) return finish();
      const { job, resource, clips, offset, retries, timeLeft } = work;
      const fresh = offset < clips.length;
      const index = fresh ? offset : retries[0];
      if (index === undefined) return finish();
      const clip = clips[index];
      if (!clip) return engine.fail(attempt, 'VOICEPRINT_PROGRESS_INVALID', false);
      const next = fresh ? offset + 1 : offset;
      const remaining = fresh ? retries : retries.slice(1);
      const progress = async (tx: pg.PoolClient, pending: number[]) => {
        await tx.query('UPDATE funasr_jobs SET voiceprint_match_offset=$2,voiceprint_retry_offsets=$3 WHERE task_id=$1',
          [asrId, next, pending]);
      };
      hasFreshSpeakers = next < clips.length;
      deferSpeaker = tx => progress(tx, [...remaining, index]);
      deadline = AbortSignal.timeout(timeLeft);
      const signal = attempt.signal ? AbortSignal.any([attempt.signal, deadline]) : deadline;
      const match = await association.recognize(userId, clip, `${asrId}:${resource.object_version}`,
        () => this.storage.read(resource.object_key, undefined, resource.object_version), Number(resource.size_bytes), signal);
      if (attempt.signal?.aborted) return false;
      if (deadline.aborted) return engine.fail(attempt, 'VOICEPRINT_MATCH_TIMEOUT', false);
      if (!match) return finish();
      const apply = async (tx: pg.PoolClient) => {
        if (match.links.length) {
          const authorized = await association.confirm(tx, userId, match);
          if (!authorized.length) throw new DomainError(503, 'VOICEPRINT_ROSTER_CHANGED');
          await this.store.associateSpeakers(tx, userId, job, authorized);
        }
        await progress(tx, remaining);
        if (deadline?.aborted) throw new DomainError(409, 'VOICEPRINT_MATCH_TIMEOUT');
      };
      return !hasFreshSpeakers && !remaining.length ? await finish(apply) : await yieldVoiceprint(engine, attempt, 0, apply);
    } catch (error) {
      if (attempt.signal?.aborted) return false;
      if (deadline?.aborted) return engine.fail(attempt, 'VOICEPRINT_MATCH_TIMEOUT', false);
      const retry = voiceprintRetry(error, attempt.task);
      if (!retry) return error instanceof DomainError ? engine.fail(attempt, error.code, false)
        : engine.fail(attempt, 'VOICEPRINT_MATCH_FAILED', true);
      if (retry.code === 'VOICEPRINT_SERVICE_BUSY') return yieldVoiceprint(engine, attempt, retry.delay, undefined, retry.code);
      return yieldVoiceprint(engine, attempt, hasFreshSpeakers ? 0 : retry.delay, deferSpeaker, retry.code);
    }
  }
}
