import type { ConsistencyLevelEnum, MilvusClient } from '@zilliz/milvus2-sdk-node';
import { voiceprintMilvusTimeoutMs } from './connection.js';
import { checked, dimension, type VoiceprintTarget } from './schema.js';
import { DomainError } from '../../lib/domain-error.js';

export interface Template { personId: string; modelId: string; vector: number[] }
export interface TemplateRef { id: string; personId: string }
export interface TemplateStore {
  put(userId: string, id: string, template: Template, startBefore: number): Promise<void>;
  candidates(userId: string, modelId: string, refs: readonly TemplateRef[]): Promise<Template[]>;
  remove(ids: readonly string[]): Promise<void>;
  removeLegacy(userId: string, personId: string): Promise<void>;
}

export const validPerson = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/u.test(value);
export const validModel = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= 256 && /^[\x21-\x7e]+$/u.test(value);
export const validVector = (value: unknown): value is number[] =>
  Array.isArray(value) && value.length === dimension && value.every(Number.isFinite)
  && Math.abs(Math.hypot(...value) - 1) <= 1e-4;

export const maxCandidates = 5;

// The SDK treats numeric Strong (zero) as falsy when composing a query.
const strong = 'Strong' as unknown as ConsistencyLevelEnum;

export class MilvusVoiceprints implements TemplateStore {
  private client?: MilvusClient;
  private readonly scope: { db_name: string; collection_name: string };
  constructor(target: VoiceprintTarget, private readonly connect: () => MilvusClient) {
    this.scope = { db_name: target.database, collection_name: target.collection };
  }

  async put(userId: string, id: string, { personId, modelId, vector }: Template, startBefore: number) {
    if (!userId || Buffer.byteLength(userId) > 256 || !validPerson(personId) || !validModel(modelId) || !validVector(vector)) {
      throw new Error('VOICEPRINT_TEMPLATE_INVALID');
    }
    await this.run(async client => {
      if (performance.now() >= startBefore) throw new DomainError(409, 'VOICEPRINT_ENROLLMENT_SUPERSEDED');
      // Upsert uses its own deadline, independent of the SDK client's default.
      const result = await client.upsert({ ...this.scope, timeout: voiceprintMilvusTimeoutMs, data: [{
        template_id: id, user_id: userId, person_id: personId,
        model_id: modelId, embedding: vector,
      }] });
      checked(result.status, 'UPSERT');
      if (result.err_index?.length || Number(result.upsert_cnt) !== 1) throw new Error('VOICEPRINT_MILVUS_UPSERT_FAILED');
    });
  }

  async candidates(userId: string, modelId: string, refs: readonly TemplateRef[]) {
    if (!userId || !validModel(modelId)) throw new Error('VOICEPRINT_SCOPE_INVALID');
    if (!refs.length) return [];
    const byId = new Map(refs.map(ref => [ref.id, ref.personId]));
    return this.run(async client => {
      const result = await client.query({ ...this.scope, consistency_level: strong, limit: maxCandidates + 1,
        filter: 'user_id == {owner} and model_id == {model} and template_id in {ids}',
        exprValues: { owner: userId, model: modelId, ids: [...byId.keys()] },
        output_fields: ['template_id', 'user_id', 'model_id', 'person_id', 'embedding'],
      });
      checked(result.status, 'QUERY');
      const templates: Template[] = [];
      for (const row of result.data) {
        const personId: unknown = row.person_id;
        if (!validPerson(personId) || row.user_id !== userId || row.model_id !== modelId
          || byId.get(String(row.template_id)) !== personId || !validVector(row.embedding)) {
          return [];
        }
        byId.delete(String(row.template_id));
        templates.push({ personId, modelId, vector: row.embedding });
      }
      return byId.size ? [] : templates;
    });
  }

  async remove(ids: readonly string[]) {
    if (!ids.length) return;
    await this.run(async client => {
      const result = await client.deleteEntities({ ...this.scope, consistency_level: 'Strong',
        filter: 'template_id in {ids}', exprValues: { ids: [...ids] } });
      checked(result.status, 'DELETE');
    });
  }

  async removeLegacy(userId: string, personId: string) {
    await this.run(async client => {
      const result = await client.deleteEntities({ ...this.scope, consistency_level: 'Strong',
        filter: 'user_id == {owner} and person_id == {person} and not (template_id like "%-%")',
        exprValues: { owner: userId, person: personId } });
      checked(result.status, 'DELETE');
    });
  }

  async close() {
    const client = this.client;
    this.client = undefined;
    await client?.closeConnection();
  }

  private async run<T>(operation: (client: MilvusClient) => Promise<T>): Promise<T> {
    try {
      const client = this.client ??= this.connect();
      try { await client.connectPromise; }
      catch (error) {
        if (this.client === client) await this.close().catch(() => undefined);
        throw error;
      }
      return await operation(client);
    } catch (error) {
      if (error instanceof DomainError) throw error;
      throw new DomainError(503, 'VOICEPRINT_STORE_UNAVAILABLE');
    }
  }
}
