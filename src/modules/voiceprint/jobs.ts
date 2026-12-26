import { yieldVoiceprint } from './task-dispatch.js';
import type pg from 'pg';
import { maxClipBytes } from '../../integrations/voiceprint/client.js';
import { lockOwnedAttemptTx } from '../tasks/lifecycle.js';
import { lockRoster } from './roster.js';
import { readAudio, registerTemplate, type RegistrationServices } from './service.js';
import { DomainError } from '../../lib/domain-error.js';
import { transaction } from '../identity/store.js';
import type { StoragePort } from '../storage/port.js';
import { replaceResourceRefs } from '../storage/references.js';
import type { Attempt } from '../tasks/execution.js';
import type { TaskEngine } from '../tasks/engine.js';
import { hash } from '../tasks/model.js';
import {
  enrollmentKind, enrollmentReference, people, verifyTarget,
  type Enrollment, type EnrollmentTarget,
} from './model.js';

import { voiceprintRetry } from './recovery.js';

interface Source {
  mime_type: string;
  object_key: string;
  object_version: string;
  size_bytes: string;
  body: string;
  consented_at: Date;
}

/** Only the maintenance worker owns storage cleanup. Queue and scheduler terminal states share this path. */
export async function releaseFinishedVoiceprintSamples(pool: pg.Pool, limit: number) {
  const { rows } = await pool.query<{ user_id: string; id: string }>(`
    SELECT t.user_id,t.id FROM tasks t
    JOIN resource_refs ref ON ref.ref_id_external=t.id::text AND ref.user_id=t.user_id AND ref.ref_kind=$2
    WHERE t.kind=$1 AND t.state IN ('succeeded','failed','cancelled')
    ORDER BY t.updated_at,t.id LIMIT $3`, [enrollmentKind, enrollmentReference, limit]);
  for (const task of rows) {
    await transaction(pool, async tx => {
      if (!(await tx.query("SELECT id FROM users WHERE id=$1 FOR UPDATE", [task.user_id])).rowCount) return;
      await replaceResourceRefs(tx, task.user_id, enrollmentReference, task.id, []);
    });
  }
}

export class VoiceprintJobs {
  constructor(private readonly pool: pg.Pool, private readonly storage: StoragePort,
    private readonly bucket: string, private readonly services: RegistrationServices, private readonly consentVersion: string) {}

  async execute(attempt: Attempt, engine: Pick<TaskEngine, 'fail' | 'finish' | 'runTransaction'>) {
    const userId = attempt.task.user_id;
    if (!userId) return engine.fail(attempt, 'VOICEPRINT_INPUT_UNAVAILABLE', false);
    try {
      const { rows: [source] } = await this.pool.query<Source>(`
        SELECT r.mime_type,r.object_key,r.object_version,r.size_bytes,i.body,t.created_at AS consented_at
        FROM tasks t JOIN task_inputs i ON i.id=t.input_id AND i.user_id=t.user_id
        JOIN resource_refs ref ON ref.ref_id_external=t.id::text AND ref.user_id=t.user_id AND ref.ref_kind=$3
        JOIN resources r ON r.resource_id=ref.resource_id AND r.user_id=ref.user_id
        WHERE t.id=$1 AND t.user_id=$2 AND r.status='ready' AND r.storage_driver='aliyun-oss' AND r.storage_bucket=$4
          AND r.meta->>'purpose'='voiceprint' AND r.resource_id::text=(i.body::jsonb->>'resourceId')
          AND EXISTS (SELECT 1 FROM users WHERE id=$2 AND status='active' AND deleted_at IS NULL)`,
      [attempt.task.id, userId, enrollmentReference, this.bucket]);
      if (!source) throw new DomainError(404, 'VOICEPRINT_INPUT_UNAVAILABLE');

      const input = JSON.parse(source.body) as Enrollment & { target: EnrollmentTarget & { personId: string } };
      const { target, consentVersion } = input;
      const { personId } = target;
      const size = Number(source.size_bytes);
      if (!Number.isSafeInteger(size) || size < 1 || size > maxClipBytes || !source.object_version
        || !source.mime_type.startsWith('audio/')) throw new DomainError(422, 'VOICEPRINT_AUDIO_INVALID');

      const check = async (tx: pg.PoolClient) => {
        const user = await tx.query("SELECT id FROM users WHERE id=$1 AND status='active' AND deleted_at IS NULL FOR UPDATE", [userId]);
        if (!user.rowCount) throw new DomainError(401, 'UNAUTHORIZED');
        await lockRoster(tx, userId);
        if (consentVersion !== this.consentVersion) throw new DomainError(400, 'VOICEPRINT_CONSENT_INVALID');
        verifyTarget(await people(tx, userId), target);
      };
      const authorize = async (tx: pg.PoolClient) => {
        const task = await lockOwnedAttemptTx(tx, attempt);
        if (task?.user_id !== userId || task.cancel_requested_at) throw new DomainError(409, 'VOICEPRINT_ENROLLMENT_SUPERSEDED');
        await check(tx);
      };
      return await registerTemplate(this.services, { userId, authorize }, personId,
        () => readAudio(this.storage, { ...source, size_bytes: size }),
        publish => engine.finish(attempt, hash(personId), 0, async tx => {
          await check(tx);
          await publish(tx);
          const values = [personId, userId, consentVersion, source.consented_at];
          if ('version' in target) {
            await tx.query(`UPDATE voiceprint_people SET consent_version=$3,consented_at=$4,
              version=version+1,updated_at=now() WHERE person_id=$1 AND user_id=$2`, values);
          } else {
            await tx.query(`INSERT INTO voiceprint_people(person_id,user_id,consent_version,consented_at,is_self,display_name)
              VALUES($1,$2,$3,$4,$5,$6)`, [...values, target.isSelf, target.displayName]);
          }
        }), true, attempt.signal);
    } catch (error) {
      if (attempt.signal?.aborted) return false;
      const retry = voiceprintRetry(error, attempt.task);
      if (retry) return yieldVoiceprint(engine, attempt, retry.delay, undefined, retry.code);
      if (error instanceof DomainError) {
        if (error.statusCode === 413) return engine.fail(attempt, 'VOICEPRINT_AUDIO_TOO_LARGE', false);
        if (error.statusCode === 422 && error.code === 'VOICEPRINT_AUDIO_REJECTED') {
          return engine.fail(attempt, 'VOICEPRINT_AUDIO_INVALID', false);
        }
        if (error.statusCode < 500 && error.statusCode !== 429) return engine.fail(attempt, error.code, false);
      }
      return engine.fail(attempt, 'VOICEPRINT_SERVICE_UNAVAILABLE', true);
    }
  }
}
