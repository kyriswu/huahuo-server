import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { voiceprintBusyDelay } from '../../integrations/voiceprint/client.js';
import type { FunAsrStore } from '../funasr/store.js';
import { transaction } from '../identity/store.js';
import type { StoragePort } from '../storage/port.js';
import type { Attempt } from '../tasks/execution.js';
import type { TaskEngine } from '../tasks/engine.js';
import { lockOwnedAttemptTx } from '../tasks/lifecycle.js';
import { enqueueIntent, event, hash, newTaskMaxAttempts, type TaskRow } from '../tasks/model.js';
import type { VoiceprintAssociation } from './association.js';
import { speakerClips } from './audio-clips.js';
import { voiceprintEnabled, voiceprintMatchKind } from './model.js';

/** Called in the transaction that completes ASR. Legacy Schedulers ignore this external wait. */
export async function enqueueVoiceprintMatch(tx: pg.PoolClient, asr: TaskRow) {
  if (!asr.user_id || !await voiceprintEnabled(tx, asr.user_id)) return;
  const match = await tx.query<{ id: string }>(`INSERT INTO tasks(id,user_id,kind,queue,state,trace_id,max_attempts,external_reference)
    VALUES($1,$2,$3,'voiceprint','waiting_external',$4,$5,$6)
    ON CONFLICT (external_reference) WHERE kind='voiceprint.match-transcript' DO NOTHING RETURNING id`,
  [randomUUID(), asr.user_id, voiceprintMatchKind, asr.trace_id, newTaskMaxAttempts(), asr.id]);
  const task = match.rows[0];
  if (task) {
    await enqueueIntent(tx, task.id);
    await event(tx, task.id);
  }
}

export class VoiceprintMatchJobs {
  constructor(private readonly pool: pg.Pool, private readonly store: FunAsrStore,
    private readonly storage: StoragePort, private readonly driver: string, private readonly bucket: string | undefined,
    private readonly association?: VoiceprintAssociation) {}

  async execute(attempt: Attempt, engine: Pick<TaskEngine, 'finish' | 'yieldVoiceprint'>) {
    const { user_id: userId, external_reference: asrId } = attempt.task;
    const association = this.association;
    const finish = (apply?: (tx: pg.PoolClient) => Promise<void>) =>
      engine.finish(attempt, hash(attempt.task.id), 0, apply);
    if (!userId || !asrId || !association) return finish();

    const work = await transaction(this.pool, async tx => {
      if (!await lockOwnedAttemptTx(tx, attempt)) return;
      const { rows: [source] } = await tx.query<{ voiceprint_match_offset: number }>(`
        SELECT j.voiceprint_match_offset FROM funasr_jobs j JOIN tasks t ON t.id=j.task_id
        WHERE j.task_id=$1 AND t.user_id=$2 AND t.state='succeeded' AND j.finished_at IS NOT NULL`, [asrId, userId]);
      if (!source) return;
      const job = await this.store.forTask(tx, asrId);
      const transcript = await this.store.voiceprintInput(tx, userId, job);
      if (!transcript) return;
      const resource = await this.store.audioSource(tx, userId, job, this.driver, this.bucket);
      if (resource) return { job, transcript, resource, offset: source.voiceprint_match_offset };
    });
    if (attempt.signal?.aborted) return false;
    if (!work) return finish();
    const { job, transcript, resource, offset } = work;
    const clips = speakerClips(transcript.segments, transcript.durationSeconds);
    const clip = clips[offset];
    if (!clip) return finish();
    try {
      const match = await association.recognize(userId, clip, `${asrId}:${resource.object_version}`,
        () => this.storage.read(resource.object_key, undefined, resource.object_version), Number(resource.size_bytes), attempt.signal);
      if (attempt.signal?.aborted) return false;
      if (!match) return finish();
      const apply = async (tx: pg.PoolClient) => {
        if (match.links.length) {
          const authorized = await association.confirm(tx, userId, match);
          await this.store.associateSpeakers(tx, userId, job, authorized);
        }
        await tx.query('UPDATE funasr_jobs SET voiceprint_match_offset=$2 WHERE task_id=$1', [asrId, offset + 1]);
      };
      return offset + 1 === clips.length ? await finish(apply) : await engine.yieldVoiceprint(attempt, 0, apply);
    } catch (error) {
      if (attempt.signal?.aborted) return false;
      const delay = voiceprintBusyDelay(error);
      if (delay !== undefined) return engine.yieldVoiceprint(attempt, delay);
      throw error;
    }
  }
}
