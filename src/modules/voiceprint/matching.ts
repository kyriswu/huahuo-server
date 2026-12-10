import type { VoiceprintConfig } from '../../config/voiceprint.js';
import { VoiceprintClient, unknownSpeaker, type Decision } from '../../integrations/voiceprint/client.js';
import { voiceprintMilvusClient } from '../../integrations/voiceprint/connection.js';
import { MilvusVoiceprints, type Template, type TemplateStore } from '../../integrations/voiceprint/store.js';

export interface Roster { modelId: string; candidates: Template[] }
type Inference = Pick<VoiceprintClient, 'model' | 'embed' | 'recognize'>;

export class VoiceprintMatching {
  constructor(private readonly store: TemplateStore, private readonly inference: Inference,
    private readonly policy: VoiceprintConfig['policy']) {}

  async roster(userId: string, people?: readonly string[], signal?: AbortSignal): Promise<Roster> {
    const modelId = await this.inference.model(signal);
    return { modelId, candidates: await this.store.candidates(userId, modelId, people) };
  }

  match(audio: Blob, { modelId, candidates }: Roster, signal?: AbortSignal): Promise<Decision> {
    if (!candidates.length) return Promise.resolve(unknownSpeaker);
    return this.inference.recognize(audio, modelId, candidates, this.policy, signal);
  }

  /** A replaced or revoked template, or a change in the competitors, invalidates the decision. */
  async isCurrent(userId: string, roster: Roster, people?: readonly string[]): Promise<boolean> {
    const current = await this.store.candidates(userId, roster.modelId, people);
    if (current.length !== roster.candidates.length) return false;
    return current.every(template => {
      const previous = roster.candidates.find(item => item.personId === template.personId);
      return previous && template.vector.every((coordinate, index) => coordinate === previous.vector[index]);
    });
  }
}

export function createVoiceprints(config: VoiceprintConfig) {
  const store = new MilvusVoiceprints(config.target, () => voiceprintMilvusClient(config.connection, config.target.database));
  const inference = new VoiceprintClient(config.url, config.token);
  return { store, inference, matching: new VoiceprintMatching(store, inference, config.policy) };
}
