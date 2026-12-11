import { DataType } from '@zilliz/milvus2-sdk-node';
import { loadConfig } from '../../../../dist/config/config.js';
import { createMilvusClient } from '../../../../dist/integrations/search-index/milvus.js';
import { buildMilvusAssetSchema } from '../../../../dist/integrations/search-index/milvus-schema.js';
import { snapshotForSource } from '../../../../dist/modules/kb/profile.js';

const config = loadConfig('api-server');
const snapshot = snapshotForSource(config, 'content_asset', 'markdown');
const collection = { collection_name: snapshot.target.collection, timeout: 6000 };
const typeId = value => typeof value === 'number' ? value : DataType[value];
const client = createMilvusClient(config.milvus);
try {
  await client.connectPromise;
  const description = await client.describeCollection(collection);
  const fields = description.schema?.fields ?? [];
  const dimensions = snapshot.embedding.dimensions;
  const expected = buildMilvusAssetSchema(dimensions);
  if (description.status?.error_code !== 'Success' || description.schema.enable_dynamic_field
    || fields.length !== expected.length
    || expected.some(field => !fields.some(actual => actual.name === field.name && typeId(actual.data_type) === typeId(field.data_type)))
    || Number(fields.find(field => field.name === 'dense_vector')?.type_params?.find(param => param.key === 'dim')?.value) !== dimensions) {
    throw new Error('RAG_MILVUS_SCHEMA_MISMATCH');
  }
  const indexes = await client.describeIndex(collection);
  if (indexes.status?.error_code !== 'Success' || !['dense_vector', 'sparse_vector'].every(name =>
    indexes.index_descriptions.some(index => index.field_name === name && index.state === 'Finished'))) {
    throw new Error('RAG_MILVUS_INDEX_NOT_READY');
  }
} catch {
  process.stderr.write('RAG_ZILLIZ_READ_ONLY_CHECK_FAILED\n');
  process.exitCode = 1;
} finally {
  await client.closeConnection().catch(() => undefined);
}
