import type pg from 'pg';
import type { VoiceprintConfig } from '../../config/voiceprint.js';
import { maxClipBytes, unknownSpeaker, type VoiceprintClient } from '../../integrations/voiceprint/client.js';
import { maxCandidates, validPerson, type TemplateStore } from '../../integrations/voiceprint/store.js';
import { assertScope, DomainError, transaction, type Scope } from '../identity/store.js';
import type { ResourceClaims } from '../storage/resource-claims.js';
import type { StoragePort } from '../storage/port.js';
import type { VoiceprintMatching } from './matching.js';
import type { RegistrationOwner, VoiceprintRoster } from './roster.js';

interface AudioResource { object_key: string; object_version: string; size_bytes: string | number; mime_type: string }

export class VoiceprintService {
  constructor(private readonly pool: pg.Pool, private readonly store: TemplateStore,
    private readonly roster: VoiceprintRoster, private readonly inference: Pick<VoiceprintClient, 'embed'>,
    private readonly matching: VoiceprintMatching, private readonly storage: StoragePort,
    private readonly claims: Pick<ResourceClaims, 'requireCompletedUpload'>, private readonly storageDriver: string,
    private readonly storageBucket: string | undefined, private readonly config: Pick<VoiceprintConfig, 'consentVersion'>) {}

  async enroll(scope: Scope, personId: string, resourceId: string, consentVersion: string) {
    if (!validPerson(personId)) throw new DomainError(400, 'VOICEPRINT_PERSON_INVALID');
    if (consentVersion !== this.config.consentVersion) throw new DomainError(400, 'VOICEPRINT_CONSENT_INVALID');
    const owner = { userId: scope.userId, authorize: (tx: pg.PoolClient) => assertScope(tx, scope) };
    return registerTemplate({ roster: this.roster, store: this.store, inference: this.inference }, owner, personId,
      async () => readAudio(this.storage, await this.source(scope, resourceId)), (publish, modelId) => transaction(this.pool, async tx => {
        await assertScope(tx, scope);
        await publish(tx);
        return { personId, modelId };
      }));
  }

  async recognize(scope: Scope, resourceId: string, people?: readonly string[]) {
    if (people && (people.length > maxCandidates || !people.every(validPerson) || new Set(people).size !== people.length)) {
      throw new DomainError(400, 'VOICEPRINT_CANDIDATES_INVALID');
    }
    const source = await this.source(scope, resourceId);
    const roster = await this.matching.roster(scope.userId, people);
    if (!roster.candidates.length) return unknownSpeaker;
    const decision = await this.matching.match(await readAudio(this.storage, source), roster);
    return transaction(this.pool, async tx => {
      await assertScope(tx, scope);
      return await this.matching.isCurrent(tx, scope.userId, roster, people) ? decision : unknownSpeaker;
    });
  }

  async forget(scope: Scope, personId: string) {
    if (!validPerson(personId)) throw new DomainError(400, 'VOICEPRINT_PERSON_INVALID');
    await this.roster.revoke(scope, personId);
    await this.roster.cleanup(scope.userId, personId);
    await this.store.removeLegacy(scope.userId, personId);
    return { personId };
  }

  private async source(scope: Scope, resourceId: string): Promise<AudioResource & { size_bytes: number }> {
    const source = await transaction(this.pool, async tx => {
      await assertScope(tx, scope);
      const { rows: [resource] } = await tx.query<AudioResource & { readable: boolean }>(`
        SELECT object_key,object_version,size_bytes,mime_type,
          (status='ready' AND meta->>'purpose' IS DISTINCT FROM 'voiceprint' AND storage_driver=$3
           AND storage_bucket IS NOT DISTINCT FROM $4) AS readable
        FROM resources WHERE resource_id=$1 AND user_id=$2`, [resourceId, scope.userId, this.storageDriver, this.storageBucket ?? null]);
      // A stale upload receipt must never reopen a private sample or a resource being deleted.
      if (resource && !resource.readable) throw new DomainError(404, 'RESOURCE_NOT_FOUND');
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
}

export async function readAudio(storage: StoragePort, { object_key, object_version, mime_type, size_bytes: size }: AudioResource & { size_bytes: number }) {
  const signal = AbortSignal.timeout(15_000);
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  const body = await storage.read(object_key, undefined, object_version)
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
  } catch (error) {
    if (error instanceof DomainError) throw error;
    throw new DomainError(503, 'VOICEPRINT_AUDIO_UNAVAILABLE');
  } finally {
    signal.removeEventListener('abort', abort);
    body.destroy();
  }
  if (bytes !== size) throw new DomainError(503, 'VOICEPRINT_AUDIO_UNAVAILABLE');
  return new Blob([new Uint8Array(Buffer.concat(chunks, bytes))], { type: mime_type });
}

export interface RegistrationServices {
  roster: VoiceprintRoster;
  store: Pick<TemplateStore, 'put'>;
  inference: Pick<VoiceprintClient, 'embed'>;
}

// The caller commits the template switch together with its own business effects.
export async function registerTemplate<T extends boolean | { personId: string; modelId: string }>(services: RegistrationServices, owner: RegistrationOwner, personId: string,
  audio: () => Promise<Blob>, commit: (publish: (tx: pg.PoolClient) => Promise<void>, modelId: string) => Promise<T>,
  appSample = false, signal?: AbortSignal) {
  const { roster, inference, store } = services;
  const id = await roster.begin(owner, personId);
  let stagedModelId: string | undefined;
  let uploaded = false;
  try {
    const { modelId, vector } = await inference.embed(await audio(), appSample, signal);
    const startBefore = performance.now() + 30_000;
    await roster.stage(owner, id, modelId);
    stagedModelId = modelId;
    await store.put(owner.userId, id, { personId, modelId, vector }, startBefore);
    uploaded = true;
    const result = await commit(tx => roster.publish(tx, owner.userId, personId, modelId, id), modelId);
    if (result === false) await roster.abandon(owner.userId, personId, id, modelId, true);
    return result;
  } catch (error) {
    await roster.abandon(owner.userId, personId, id, stagedModelId, uploaded).catch(() => undefined);
    throw error;
  } finally {
    await roster.cleanup(owner.userId, personId).catch(() => undefined);
  }
}
