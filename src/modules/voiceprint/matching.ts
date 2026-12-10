import type pg from 'pg';
import type { VoiceprintConfig } from '../../config/voiceprint.js';
import { VoiceprintClient, unknownSpeaker, type Decision } from '../../integrations/voiceprint/client.js';
import { voiceprintMilvusClient } from '../../integrations/voiceprint/connection.js';
import { MilvusVoiceprints, type Template, type TemplateRef, type TemplateStore } from '../../integrations/voiceprint/store.js';
import { VoiceprintRoster } from './roster.js';

export interface Roster { modelId: string; refs: TemplateRef[]; candidates: Template[] }
type Inference = Pick<VoiceprintClient, 'model' | 'recognize'>;

export class VoiceprintMatching {
  constructor(private readonly pool: pg.Pool, private readonly state: Pick<VoiceprintRoster, 'read' | 'confirm'>,
    private readonly store: Pick<TemplateStore, 'candidates'>, private readonly inference: Inference,
    private readonly policy: VoiceprintConfig['policy']) {}

  async roster(userId: string, people?: readonly string[], signal?: AbortSignal): Promise<Roster> {
    const modelId = await this.inference.model(signal);
    const refs = await this.state.read(this.pool, userId, modelId, people);
    return { modelId, refs, candidates: await this.store.candidates(userId, modelId, refs) };
  }

  match(audio: Blob, { modelId, candidates }: Roster, signal?: AbortSignal): Promise<Decision> {
    if (!candidates.length) return Promise.resolve(unknownSpeaker);
    return this.inference.recognize(audio, modelId, candidates, this.policy, signal);
  }

  /** A replaced or revoked template, or a change in the competitors, invalidates the decision. */
  isCurrent(tx: pg.PoolClient, userId: string, roster: Roster, people?: readonly string[]) {
    return this.state.confirm(tx, userId, roster.modelId, roster.refs, people);
  }
}

export function createVoiceprints(config: VoiceprintConfig, pool: pg.Pool) {
  const store = new MilvusVoiceprints(config.target, () => voiceprintMilvusClient(config.connection, config.target.database));
  const inference = new VoiceprintClient(config.url, config.token);
  const roster = new VoiceprintRoster(pool, store);
  return { store, inference, roster, matching: new VoiceprintMatching(pool, roster, store, inference, config.policy) };
}
