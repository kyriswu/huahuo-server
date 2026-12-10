import { createCipheriv, randomBytes, randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { VoiceprintConfig } from '../../config/voiceprints.js';
import { DomainError } from '../../lib/domain-error.js';
import { transaction } from '../identity/store.js';
import type { StoragePort } from '../storage/port.js';
import { replaceResourceRefs } from '../storage/references.js';
import type { Attempt } from '../tasks/execution.js';
import type { TaskEngine } from '../tasks/engine.js';
import { hash } from '../tasks/model.js';
import {
  enrollmentKind, enrollmentReference, maxSampleBytes, membership, people, requireVoiceprintMembership, verifyTarget,
  type Enrollment, type EnrollmentTarget,
} from './model.js';

interface Source {
  object_key: string;
  object_version: string;
  size_bytes: string;
  body: string;
  consented_at: Date;
}

async function embed(config: Extract<VoiceprintConfig, { role: 'worker' }>, audio: Buffer, signal?: AbortSignal) {
  const body = new FormData();
  body.append('audio', new Blob([new Uint8Array(audio)]), 'sample');
  const timeout = AbortSignal.timeout(25_000);
  const response = await fetch(new URL('/v1/embeddings', config.baseUrl), {
    method: 'POST', headers: { authorization: 'Bearer ' + config.token }, body,
    signal: signal ? AbortSignal.any([timeout, signal]) : timeout, redirect: 'error',
  });
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status === 422 || response.status === 413) throw new DomainError(422, 'VOICEPRINT_AUDIO_INVALID');
    if (response.status === 429 || response.status >= 500) throw new DomainError(503, 'VOICEPRINT_SERVICE_UNAVAILABLE');
    throw new DomainError(500, 'VOICEPRINT_SERVICE_CONFIGURATION');
  }
  // The trusted service returns a small JSON response. Limit reads even on malformed output.
  if (!response.body) throw new DomainError(502, 'VOICEPRINT_OUTPUT_INVALID');
  let received = 0;
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.length;
      if (received > 16_384) throw new DomainError(502, 'VOICEPRINT_OUTPUT_INVALID');
      chunks.push(Buffer.from(value));
    }
  } finally {
    await reader.cancel();
  }
  const payload = JSON.parse(Buffer.concat(chunks).toString()) as {
    modelId?: unknown; dimension?: unknown; vector?: unknown; durationMs?: unknown; speechMs?: unknown;
  } | null;
  if (!payload || typeof payload.modelId !== 'string' || !/^[A-Za-z0-9._:+-]{1,200}$/u.test(payload.modelId)
    || payload.dimension !== 192 || !Array.isArray(payload.vector) || payload.vector.length !== 192
    || !payload.vector.every(v => typeof v === 'number' && Number.isFinite(v))
    || Math.abs(Math.hypot(...payload.vector) - 1) > 0.0001
    || typeof payload.durationMs !== 'number' || !Number.isInteger(payload.durationMs)
    || typeof payload.speechMs !== 'number' || !Number.isInteger(payload.speechMs)
    || payload.speechMs > payload.durationMs) throw new DomainError(502, 'VOICEPRINT_OUTPUT_INVALID');
  if (payload.durationMs < 10_000 || payload.durationMs > 15_000 || payload.speechMs < 5000) {
    throw new DomainError(422, 'VOICEPRINT_AUDIO_INVALID');
  }
  return { modelId: payload.modelId, vector: payload.vector as number[] };
}

function sealTemplate(key: Buffer, userId: string, personId: string, modelId: string, vector: number[]) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(JSON.stringify([userId, personId, modelId])));
  const plaintext = Buffer.alloc(vector.length * 4);
  try {
    vector.forEach((value, index) => plaintext.writeFloatLE(value, index * 4));
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    return Buffer.concat([nonce, cipher.getAuthTag(), encrypted]);
  } finally {
    plaintext.fill(0);
  }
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
    private readonly bucket: string, private readonly config: Extract<VoiceprintConfig, { role: 'worker' }>) {}

  async execute(attempt: Attempt, engine: Pick<TaskEngine, 'fail' | 'finish'>) {
    const userId = attempt.task.user_id;
    if (!userId) return engine.fail(attempt, 'VOICEPRINT_INPUT_UNAVAILABLE', false);
    try {
      const { rows: [source] } = await this.pool.query<Source>(`
        SELECT r.object_key,r.object_version,r.size_bytes,i.body,t.created_at AS consented_at
        FROM tasks t JOIN task_inputs i ON i.id=t.input_id AND i.user_id=t.user_id
        JOIN resource_refs ref ON ref.ref_id_external=t.id::text AND ref.user_id=t.user_id AND ref.ref_kind=$3
        JOIN resources r ON r.resource_id=ref.resource_id AND r.user_id=ref.user_id
        WHERE t.id=$1 AND t.user_id=$2 AND r.status='ready' AND r.storage_driver='aliyun-oss' AND r.storage_bucket=$4
          AND r.meta->>'purpose'='voiceprint' AND r.resource_id::text=(i.body::jsonb->>'resourceId')
          AND EXISTS (SELECT 1 FROM users WHERE id=$2 AND status='active' AND deleted_at IS NULL)`,
      [attempt.task.id, userId, enrollmentReference, this.bucket]);
      if (!source) throw new DomainError(404, 'VOICEPRINT_INPUT_UNAVAILABLE');
      const input = JSON.parse(source.body) as Enrollment & { target: EnrollmentTarget };
      await transaction(this.pool, async tx => {
        requireVoiceprintMembership((await membership(tx, userId)).eligible);
        verifyTarget(await people(tx, userId), input.target);
      });
      const size = Number(source.size_bytes);
      if (!Number.isInteger(size) || size < 1 || size > maxSampleBytes) throw new DomainError(422, 'VOICEPRINT_AUDIO_INVALID');

      const stream = await this.storage.read(source.object_key, undefined, source.object_version);
      const abort = () => stream.destroy();
      const deadline = AbortSignal.timeout(25_000);
      const signal = attempt.signal ? AbortSignal.any([deadline, attempt.signal]) : deadline;
      const chunks: Buffer[] = [];
      let bytes = 0;
      signal.addEventListener('abort', abort, { once: true });
      try {
        if (signal.aborted) stream.destroy();
        for await (const chunk of stream as AsyncIterable<Buffer>) {
          bytes += chunk.length;
          if (bytes > size) throw new DomainError(422, 'VOICEPRINT_AUDIO_INVALID');
          chunks.push(chunk);
        }
      } finally {
        signal.removeEventListener('abort', abort);
        stream.destroy();
      }
      if (signal.aborted) throw new DomainError(503, 'VOICEPRINT_SERVICE_UNAVAILABLE');
      if (bytes !== size) throw new DomainError(422, 'VOICEPRINT_AUDIO_INVALID');
      const template = await embed(this.config, Buffer.concat(chunks, bytes), attempt.signal);
      const target = input.target;
      const personId = 'personId' in target ? target.personId : randomUUID();
      const ciphertext = sealTemplate(this.config.key, userId, personId, template.modelId, template.vector);

      return await engine.finish(attempt, hash(personId), 0, async tx => {
        const user = await tx.query("SELECT id FROM users WHERE id=$1 AND status='active' AND deleted_at IS NULL FOR UPDATE", [userId]);
        if (!user.rowCount) throw new DomainError(401, 'UNAUTHORIZED');
        requireVoiceprintMembership((await membership(tx, userId, true)).eligible);
        verifyTarget(await people(tx, userId), target);
        const values = [personId, userId, template.modelId, ciphertext, this.config.keyVersion, input.consentVersion, source.consented_at];
        if ('personId' in target) {
          await tx.query(`UPDATE voiceprints SET model_id=$3,template_ciphertext=$4,key_version=$5,
            consent_version=$6,consented_at=$7,version=version+1,updated_at=now() WHERE person_id=$1 AND user_id=$2`, values);
        } else {
          await tx.query(`INSERT INTO voiceprints(person_id,user_id,model_id,template_ciphertext,key_version,consent_version,
            consented_at,is_self,display_name) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [...values, target.isSelf, target.displayName]);
        }
      });
    } catch (error) {
      if (attempt.signal?.aborted) return false;
      if (error instanceof DomainError) return engine.fail(attempt, error.code, error.statusCode === 503 || error.statusCode === 502);
      return engine.fail(attempt, 'VOICEPRINT_SERVICE_UNAVAILABLE', true);
    }
  }
}
