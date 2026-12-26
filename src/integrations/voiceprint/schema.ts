import { DataType, type FieldType, type MilvusClient, type ResStatus } from '@zilliz/milvus2-sdk-node';

export const dimension = 192;
export const fields: FieldType[] = [
  { name: 'template_id', data_type: DataType.VarChar, max_length: 64, is_primary_key: true, autoID: false },
  { name: 'user_id', data_type: DataType.VarChar, max_length: 256 },
  { name: 'person_id', data_type: DataType.VarChar, max_length: 128 },
  { name: 'model_id', data_type: DataType.VarChar, max_length: 256 },
  { name: 'embedding', data_type: DataType.FloatVector, dim: dimension },
];

export interface VoiceprintTarget { database: string; collection: string; indexType: 'FLAT' | 'AUTOINDEX' }

export function voiceprintTarget(env: NodeJS.ProcessEnv): VoiceprintTarget {
  const database = env.VOICEPRINT_MILVUS_DATABASE?.trim() || 'default';
  const collection = env.VOICEPRINT_MILVUS_COLLECTION?.trim() || 'speaker_voiceprint';
  const indexType = env.VOICEPRINT_MILVUS_INDEX_TYPE?.trim() || 'AUTOINDEX';
  if (![database, collection].every(value => /^[a-zA-Z_][a-zA-Z0-9_]{0,254}$/u.test(value))
    || (indexType !== 'FLAT' && indexType !== 'AUTOINDEX')) throw new Error('VOICEPRINT_MILVUS_TARGET_INVALID');
  return { database, collection, indexType };
}

export function checked(status: ResStatus, operation: string): void {
  if (!['Success', '0'].includes(String(status.error_code)) || Number(status.code ?? 0) !== 0) {
    throw new Error(`VOICEPRINT_MILVUS_${operation}_FAILED`);
  }
}

/** Provisioning is additive. Re-read authoritative state after each DDL, including races with another initializer. */
export async function prepareVoiceprints(client: MilvusClient, target: VoiceprintTarget) {
  const db = { db_name: target.database };
  const collection = { ...db, collection_name: target.collection };
  const databases = await client.listDatabases();
  checked(databases.status, 'LIST_DATABASES');
  if (!databases.db_names.includes(target.database)) {
    await client.createDatabase(db);
    checked((await client.describeDatabase(db)).status, 'CREATE_DATABASE');
  }
  const exists = await client.hasCollection(collection);
  checked(exists.status, 'HAS_COLLECTION');
  if (!exists.value) {
    try { checked(await client.createCollection({ ...collection, fields, enable_dynamic_field: false, consistency_level: 'Strong' }), 'CREATE_COLLECTION'); }
    catch (error) {
      const raced = await client.hasCollection(collection);
      checked(raced.status, 'HAS_COLLECTION');
      if (!raced.value) throw error;
    }
  }
  const description = await client.describeCollection({ ...collection, cache: false });
  checked(description.status, 'DESCRIBE_COLLECTION');
  const { schema } = description;
  if (schema.enable_dynamic_field || schema.autoID || schema.fields.length !== fields.length
    || !['0', 'Strong'].includes(String(description.consistency_level))) throw new Error('VOICEPRINT_SCHEMA_INCOMPATIBLE');
  for (const expected of fields) {
    const actual = schema.fields.find(field => field.name === expected.name);
    const params = Object.fromEntries((actual?.type_params ?? []).map(pair => [pair.key, pair.value]));
    if (!actual || Number(actual.dataType ?? DataType[actual.data_type]) !== expected.data_type
      || Boolean(actual.is_primary_key) !== Boolean(expected.is_primary_key) || actual.autoID || actual.nullable
      || (expected.dim && Number(params.dim ?? actual.dim) !== expected.dim)
      || (expected.max_length && Number(params.max_length ?? actual.max_length) !== expected.max_length)) {
      throw new Error(`VOICEPRINT_SCHEMA_INCOMPATIBLE_${expected.name}`);
    }
  }
  const index = { ...collection, field_name: 'embedding' };
  let indexes = await client.describeIndex(index);
  const missing = String(indexes.status.error_code) === 'IndexNotExist' || Number(indexes.status.code) === 700
    || /index not (?:found|exist)/iu.test(indexes.status.reason);
  if (!missing) checked(indexes.status, 'DESCRIBE_INDEX');
  if (missing || !indexes.index_descriptions.some(item => item.field_name === index.field_name)) {
    await client.createIndex({ ...index, index_name: 'voiceprint_cosine', index_type: target.indexType, metric_type: 'COSINE' });
    indexes = await client.describeIndex(index);
    checked(indexes.status, 'CREATE_INDEX');
  }
  const actual = indexes.index_descriptions.find(item => item.field_name === index.field_name);
  const params = Object.fromEntries((actual?.params ?? []).map(pair => [pair.key, pair.value]));
  if (actual?.state === 'Failed' || params.metric_type !== 'COSINE' || params.index_type !== target.indexType) {
    throw new Error('VOICEPRINT_INDEX_INCOMPATIBLE');
  }
  checked(await client.loadCollectionSync(collection), 'LOAD');
  return { ...target, dimension, metric: 'COSINE', consistency: 'Strong', loaded: true };
}
