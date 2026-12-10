import type { ConsistencyLevelEnum, MilvusClient } from '@zilliz/milvus2-sdk-node';
import { digest } from '../../lib/crypto.js';
import { checked, dimension, type VoiceprintTarget } from './schema.js';
import { DomainError } from '../../lib/domain-error.js';

export interface Template { personId: string; modelId: string; vector: number[] }
export interface TemplateStore {
  put(userId: string, template: Template): Promise<void>;
  candidates(userId: string, modelId: string, people?: readonly string[]): Promise<Template[]>;
  forget(userId: string, personId: string): Promise<void>;
}

export const validPerson = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/u.test(value);
export const validModel = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= 256 && /^[\x21-\x7e]+$/u.test(value);
export const validVector = (value: unknown): value is number[] =>
  Array.isArray(value) && value.length === dimension && value.every(Number.isFinite)
  && Math.abs(Math.hypot(...value) - 1) <= 1e-4;

export const maxCandidates = 5;

const templateId = (userId: string, personId: string, modelId: string) => digest(JSON.stringify([userId, personId, modelId]));
// The SDK treats numeric Strong (zero) as falsy when composing a query.
const strong = 'Strong' as unknown as ConsistencyLevelEnum;

export class MilvusVoiceprints implements TemplateStore {
  private client?: MilvusClient;
  private readonly scope: { db_name: string; collection_name: string };
  constructor(target: VoiceprintTarget, private readonly connect: () => MilvusClient) {
    this.scope = { db_name: target.database, collection_name: target.collection };
  }

  async put(userId: string, { personId, modelId, vector }: Template) {
    if (!userId || Buffer.byteLength(userId) > 256 || !validPerson(personId) || !validModel(modelId) || !validVector(vector)) {
      throw new Error('VOICEPRINT_TEMPLATE_INVALID');
    }
    await this.run(async client => {
      const result = await client.upsert({ ...this.scope, data: [{
        template_id: templateId(userId, personId, modelId), user_id: userId, person_id: personId,
        model_id: modelId, embedding: vector,
      }] });
      checked(result.status, 'UPSERT');
      if (result.err_index?.length || Number(result.upsert_cnt) !== 1) throw new Error('VOICEPRINT_MILVUS_UPSERT_FAILED');
    });
  }

  async candidates(userId: string, modelId: string, people?: readonly string[]) {
    if (!userId || !validModel(modelId)) throw new Error('VOICEPRINT_SCOPE_INVALID');
    if (people?.length === 0) return [];
    const ids = people?.map(person => templateId(userId, person, modelId));
    return this.run(async client => {
      const result = await client.query({ ...this.scope, consistency_level: strong, limit: maxCandidates + 1,
        filter: 'user_id == {owner} and model_id == {model}' + (ids ? ' and template_id in {ids}' : ''),
        exprValues: { owner: userId, model: modelId, ...(ids && { ids }) },
        output_fields: ['template_id', 'user_id', 'model_id', 'person_id', 'embedding'],
      });
      checked(result.status, 'QUERY');
      if (result.data.length > maxCandidates) throw new Error('VOICEPRINT_STORED_ROSTER_INVALID');
      const templates = new Map<string, Template>();
      for (const row of result.data) {
        const personId: unknown = row.person_id;
        if (!validPerson(personId) || row.user_id !== userId || row.model_id !== modelId || (people && !people.includes(personId))
          || row.template_id !== templateId(userId, personId, modelId) || !validVector(row.embedding) || templates.has(personId)) {
          throw new Error('VOICEPRINT_STORED_TEMPLATE_INVALID');
        }
        templates.set(personId, { personId, modelId, vector: row.embedding });
      }
      return [...templates.values()];
    });
  }

  async forget(userId: string, personId: string) {
    if (!userId || !validPerson(personId)) throw new Error('VOICEPRINT_SCOPE_INVALID');
    // Revocation covers all model versions of this person's template in this account.
    await this.run(async client => {
      const result = await client.deleteEntities({ ...this.scope, consistency_level: 'Strong',
        filter: 'user_id == {owner} and person_id == {person}', exprValues: { owner: userId, person: personId } });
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
    } catch {
      throw new DomainError(503, 'VOICEPRINT_STORE_UNAVAILABLE');
    }
  }
}
