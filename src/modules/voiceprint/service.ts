import type pg from 'pg';
import type { VoiceprintConfig } from '../../config/voiceprint.js';
import { maxClipBytes, unknownSpeaker, type VoiceprintClient } from '../../integrations/voiceprint/client.js';
import { maxCandidates, validPerson, type TemplateStore } from '../../integrations/voiceprint/store.js';
import { assertScope, DomainError, lock, transaction, type Scope } from '../identity/store.js';
import type { ResourceClaims } from '../storage/resource-claims.js';
import type { StoragePort } from '../storage/port.js';
import type { VoiceprintMatching } from './matching.js';

export const lockVoiceprintRoster = (tx: pg.PoolClient, userId: string) => lock(tx, `voiceprint-roster:${userId}`);

interface AudioResource { object_key: string; object_version: string; size_bytes: string | number; mime_type: string }

export class VoiceprintService {
  constructor(private readonly pool: pg.Pool, private readonly store: TemplateStore,
    private readonly inference: Pick<VoiceprintClient, 'embed' | 'model'>,
    private readonly matching: VoiceprintMatching, private readonly storage: StoragePort,
    private readonly claims: Pick<ResourceClaims, 'requireCompletedUpload'>, private readonly storageDriver: string,
    private readonly storageBucket: string | undefined, private readonly config: Pick<VoiceprintConfig, 'consentVersion'>) {}

  async enroll(scope: Scope, personId: string, resourceId: string, consentVersion: string) {
    if (!validPerson(personId)) throw new DomainError(400, 'VOICEPRINT_PERSON_INVALID');
    if (consentVersion !== this.config.consentVersion) throw new DomainError(400, 'VOICEPRINT_CONSENT_INVALID');
    const source = await this.source(scope, resourceId);
    const { modelId, vector } = await this.inference.embed(await this.readAudio(source));
    // A request landing on an older model during a rollout must not publish that model's template.
    if (modelId !== await this.inference.model()) throw new DomainError(409, 'VOICEPRINT_MODEL_MISMATCH');
    return transaction(this.pool, async tx => {
      await assertScope(tx, scope);
      await lockVoiceprintRoster(tx, scope.userId);
      const roster = await this.store.candidates(scope.userId, modelId);
      if (roster.length >= maxCandidates && !roster.some(item => item.personId === personId)) {
        throw new DomainError(409, 'VOICEPRINT_LIMIT_REACHED');
      }
      await this.store.put(scope.userId, { personId, modelId, vector });
      return { personId, modelId };
    });
  }

  async recognize(scope: Scope, resourceId: string, people?: readonly string[]) {
    if (people && (people.length > maxCandidates || !people.every(validPerson) || new Set(people).size !== people.length)) {
      throw new DomainError(400, 'VOICEPRINT_CANDIDATES_INVALID');
    }
    const source = await this.source(scope, resourceId);
    const roster = await this.matching.roster(scope.userId, people);
    if (!roster.candidates.length) return unknownSpeaker;
    const decision = await this.matching.match(await this.readAudio(source), roster);
    return transaction(this.pool, async tx => {
      await assertScope(tx, scope);
      await lockVoiceprintRoster(tx, scope.userId);
      return await this.matching.isCurrent(scope.userId, roster, people) ? decision : unknownSpeaker;
    });
  }

  forget(scope: Scope, personId: string) {
    if (!validPerson(personId)) throw new DomainError(400, 'VOICEPRINT_PERSON_INVALID');
    return transaction(this.pool, async tx => {
      await assertScope(tx, scope);
      await lockVoiceprintRoster(tx, scope.userId);
      await this.store.forget(scope.userId, personId);
      return { personId };
    });
  }

  private async source(scope: Scope, resourceId: string): Promise<AudioResource & { size_bytes: number }> {
    const source = await transaction(this.pool, async tx => {
      await assertScope(tx, scope);
      const { rows: [resource] } = await tx.query<AudioResource>(`
        SELECT object_key,object_version,size_bytes,mime_type FROM resources
        WHERE resource_id=$1 AND user_id=$2 AND status='ready' AND storage_driver=$3
          AND storage_bucket IS NOT DISTINCT FROM $4`, [resourceId, scope.userId, this.storageDriver, this.storageBucket ?? null]);
      if (resource) return resource;
      const upload = await this.claims.requireCompletedUpload(scope, resourceId);
      return { object_key: upload.id, object_version: upload.object!.version, size_bytes: upload.sizeBytes, mime_type: upload.mimeType };
    });
    const size = Number(source.size_bytes);
    if (!source.mime_type.toLowerCase().startsWith('audio/') || !source.object_version || !Number.isSafeInteger(size) || size < 1) {
      throw new DomainError(422, 'VOICEPRINT_AUDIO_REJECTED');
    }
    if (size > maxClipBytes) throw new DomainError(413, 'VOICEPRINT_AUDIO_TOO_LARGE');
    return { ...source, size_bytes: size };
  }

  private async readAudio({ object_key, object_version, mime_type, size_bytes: size }: AudioResource & { size_bytes: number }) {
    const signal = AbortSignal.timeout(15_000);
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    const body = await this.storage.read(object_key, undefined, object_version)
      .catch(() => { throw new DomainError(503, 'VOICEPRINT_AUDIO_UNAVAILABLE'); });
    const abort = () => body.destroy(new DomainError(503, 'VOICEPRINT_AUDIO_UNAVAILABLE'));
    signal.addEventListener('abort', abort, { once: true });
    try {
      if (signal.aborted) abort();
      for await (const chunk of body) {
        if (!(chunk instanceof Uint8Array) || (bytes += chunk.byteLength) > size) {
          throw new DomainError(422, 'VOICEPRINT_AUDIO_REJECTED');
        }
        chunks.push(chunk);
      }
    } finally {
      signal.removeEventListener('abort', abort);
      body.destroy();
    }
    if (bytes !== size) throw new DomainError(422, 'VOICEPRINT_AUDIO_REJECTED');
    return new Blob([new Uint8Array(Buffer.concat(chunks, bytes))], { type: mime_type });
  }
}
