import { DomainError } from '../../lib/domain-error.js';
import type pg from 'pg';
import type { VoiceprintConfig } from '../../config/voiceprint.js';
import { VoiceprintClient, unknownSpeaker, type Decision } from '../../integrations/voiceprint/client.js';
import { voiceprintMilvusClient } from '../../integrations/voiceprint/connection.js';
import { MilvusVoiceprints, type Template, type TemplateRef, type TemplateStore } from '../../integrations/voiceprint/store.js';
import { voiceprintEnabled } from './model.js';
import { lockRoster, VoiceprintRoster } from './roster.js';

export interface Roster { modelId: string; refs: TemplateRef[]; candidates: Template[] }
interface AuthorizedTemplate extends TemplateRef { version: string; displayName: string }
export interface AuthorizedRoster extends Roster { refs: AuthorizedTemplate[] }
type Inference = Pick<VoiceprintClient, 'model' | 'recognize'>;

export class VoiceprintMatching {
  constructor(private readonly pool: pg.Pool, private readonly state: Pick<VoiceprintRoster, 'read' | 'confirm'>,
    private readonly store: Pick<TemplateStore, 'candidates'>, private readonly inference: Inference,
    private readonly policy: VoiceprintConfig['policy'], private readonly consentVersion: string) {}

  async roster(userId: string, people?: readonly string[], signal?: AbortSignal): Promise<Roster> {
    const modelId = await this.inference.model(signal);
    const refs = await this.state.read(this.pool, userId, modelId, people);
    return { modelId, refs, candidates: await this.candidates(userId, modelId, refs) };
  }

  private async authorizedRefs(db: pg.Pool | pg.PoolClient, userId: string, modelId: string) {
    const { rows } = await db.query<AuthorizedTemplate & { compatible: boolean }>(`SELECT t.template_id AS id,
        t.person_id AS "personId",p.version,p.display_name AS "displayName",t.model_id=$2 AS compatible
      FROM voiceprint_templates t JOIN voiceprint_people p USING (user_id,person_id)
      JOIN users u ON u.id=t.user_id
      WHERE t.user_id=$1 AND t.state='active' AND p.consent_version=$3
        AND u.status='active' AND u.deleted_at IS NULL ORDER BY t.template_id`,
    [userId, modelId, this.consentVersion]);
    const refs = rows.filter(row => row.compatible);
    const covered = new Set(refs.map(ref => ref.personId));
    if (rows.some(row => !covered.has(row.personId))) throw new DomainError(409, 'VOICEPRINT_MODEL_MISMATCH');
    return refs;
  }

  private async candidates(userId: string, modelId: string, refs: TemplateRef[]) {
    const candidates = await this.store.candidates(userId, modelId, refs);
    if (candidates.length !== refs.length) throw new DomainError(503, 'VOICEPRINT_TEMPLATES_INCOMPLETE');
    return candidates;
  }

  async authorizedRoster(userId: string, signal?: AbortSignal): Promise<AuthorizedRoster> {
    if (!await voiceprintEnabled(this.pool, userId)) return { modelId: '', refs: [], candidates: [] };
    const modelId = await this.inference.model(signal);
    const refs = await this.authorizedRefs(this.pool, userId, modelId);
    return { modelId, refs, candidates: await this.candidates(userId, modelId, refs) };
  }

  async stillAuthorized(tx: pg.PoolClient, userId: string, roster: AuthorizedRoster) {
    await lockRoster(tx, userId);
    if (!await voiceprintEnabled(tx, userId)) return false;
    const refs = await this.authorizedRefs(tx, userId, roster.modelId);
    return refs.length === roster.refs.length && refs.every((ref, i) =>
      ref.id === roster.refs[i]?.id && ref.version === roster.refs[i]?.version);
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
  return { store, inference, roster, matching: new VoiceprintMatching(pool, roster, store, inference, config.policy, config.consentVersion) };
}
