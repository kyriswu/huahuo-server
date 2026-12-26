import { afterAll, beforeAll, describe, it, expect, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { loadConfig } from '../../src/config/config.js';
import { createMilvusClient, createMilvusKeywordIndex, createMilvusVectorIndex, createMilvusHybridIndex, hasReadableMilvusCollection } from '../../src/integrations/search-index/milvus.js';
import type { KeywordIndex, VectorIndex, HybridIndex, VectorPoint, SearchOptions } from '../../src/lib/search-index/types.js';
import { configureTestMilvus } from '../support/milvus.js';

// Standalone adapter tests run only against the runner's local ephemeral Milvus.
// They never add collections to a configured shared/cloud Milvus database.
const enabled = process.env.TEST_MILVUS_MODE === 'local' && Boolean(process.env.TEST_MILVUS_ADDRESS);
describe.skipIf(!enabled)('portable search adapters on real ephemeral Milvus', () => {
  const prefix = 'huahuo_test_ports_' + randomUUID().replaceAll('-', '');
  const names = { keyword: prefix + '_keyword', vector: prefix + '_vector', hybrid: prefix + '_hybrid',
    original: prefix + '_original', renamed: prefix + '_renamed' };
  let milvusConfig: ReturnType<typeof loadConfig>['milvus'];
  let client:ReturnType<typeof createMilvusClient>,keyword:KeywordIndex,vector:VectorIndex,native:HybridIndex;
  beforeAll(async () => {
    const database = process.env.TEST_DATABASE_MIGRATION_URL!;
    if (!database || !/^huahuo_test_/.test(new URL(database).pathname.slice(1))) throw new Error('ISOLATED_DATABASE_REQUIRED');
    const config = loadConfig('migrate', { DATABASE_URL: database });
    configureTestMilvus(config);
    if (!config.milvus.address?.startsWith('127.0.0.1:')) throw new Error('EPHEMERAL_LOCAL_MILVUS_REQUIRED');
    milvusConfig = config.milvus;
    client = createMilvusClient(milvusConfig);
    const common = { ...config.milvus, dimensions: 4, maxContentChars: 2000, createIfMissing: true };
    keyword = createMilvusKeywordIndex({ ...common, collection: names.keyword });
    vector = createMilvusVectorIndex({ ...common, collection: names.vector });
    native = createMilvusHybridIndex({ ...common, collection: names.hybrid });
    await Promise.all([keyword.ensureReady(), vector.ensureReady(), native.ensureReady()]);
  }, 60_000);
  afterAll(async () => {
    try {
      await Promise.all([keyword?.close(), vector?.close(), native?.close()]);
      if(!client)return;
      for (const name of Object.values(names)) {
        if (!name.startsWith(prefix + '_')) throw new Error('TEST_COLLECTION_OWNERSHIP_REQUIRED');
        const exists = await client.hasCollection({ collection_name: name });
        if (exists.value) {
          const dropped = await client.dropCollection({ collection_name: name });
          expect(String(dropped.error_code)).toBe('Success');
        }
      }
    } finally { await client?.closeConnection(); }
  }, 30_000);
  const scopeFor = (ids: readonly string[]): SearchOptions => ({ scope: { userId: 'user', workspaceId: 'workspace', pointIds: ids }, limit: 10 });
  const point = (id: string): VectorPoint => ({ id, userId: 'user', workspaceId: 'workspace', sourceId: 'source', sourceType: 'future-business', content: 'spectroscope needle ' + id, embedding: [1, 0, 0, 0] });

  it('creates keyword-only, vector-only and native hybrid storage independently of business names', async () => {
    const fields = async (name: string) => (await client.describeCollection({ collection_name: name })).schema.fields.map(f => f.name);
    expect(await fields(names.keyword)).toContain('sparse_vector'); expect(await fields(names.keyword)).not.toContain('dense_vector');
    expect(await fields(names.vector)).toContain('dense_vector'); expect(await fields(names.vector)).not.toContain('sparse_vector');
    expect(await fields(names.hybrid)).toEqual(expect.arrayContaining(['sparse_vector', 'dense_vector']));
  });

  it('checks existing collection access without creating a missing collection', async () => {
    const missing = prefix + '_missing';
    await expect(hasReadableMilvusCollection(milvusConfig, names.hybrid)).resolves.toBe(true);
    await expect(hasReadableMilvusCollection({ ...milvusConfig, createIfMissing: true }, missing)).resolves.toBe(false);
    expect((await client.hasCollection({ collection_name: missing })).value).toBe(false);
  });

  it('preserves keyword visibility, stable IDs, scope/filter isolation and idempotent deletion', async () => {
    const a = point('keyword-a'), foreign = { ...point('keyword-b'), userId: 'other-user' };
    const texts = [a, foreign].map(p => ({ id: p.id, userId: p.userId, workspaceId: p.workspaceId, sourceId: p.sourceId, sourceType: p.sourceType, content: p.content }));
    await keyword.upsert(texts); await keyword.upsert(texts);
    const options = { ...scopeFor(texts.map(p => p.id)), filter: { sourceTypes: ['future-business'], sourceIds: ['source'] } };
    await vi.waitFor(async () => expect((await keyword.searchKeyword('spectroscope', options)).map(h => h.chunkKey)).toEqual(['keyword-a']), { timeout: 5000 });
    expect(await keyword.searchKeyword('spectroscope', { ...options, filter: { sourceTypes: ['different-business'] } })).toEqual([]);
    await keyword.deletePoints(['keyword-a']); await keyword.deletePoints(['keyword-a']);
    await vi.waitFor(async () => expect(await keyword.searchKeyword('spectroscope', options)).toEqual([]), { timeout: 5000 });
  });

  it('supports native hybrid with tenant isolation', async () => {
    const points = [point('hybrid-a'), { ...point('hybrid-b'), userId: 'other-user' }];
    await native.upsert(points);
    const options = scopeFor(points.map(p => p.id));
    await vi.waitFor(async () => expect((await native.hybridSearch([1, 0, 0, 0], 'spectroscope', options)).map(h => h.chunkKey)).toEqual(['hybrid-a']), { timeout: 5000 });

  });

  it('retains the hybrid collection identity and searchable points after a rename', async () => {
    const options = { ...milvusConfig, dimensions: 4, maxContentChars: 2000 };
    const original = createMilvusHybridIndex({ ...options, collection: names.original, createIfMissing: true });
    const savedPoint = point('rename-check');
    try {
      await original.ensureReady();
      await original.upsert([savedPoint]);
      const before = await client.describeCollection({ collection_name: names.original });
      expect(before.status.error_code).toBe('Success');
      const changed = await client.renameCollection({ collection_name: names.original, new_collection_name: names.renamed });
      expect(changed.error_code, changed.reason).toBe('Success');
      const after = await client.describeCollection({ collection_name: names.renamed });
      expect(after).toMatchObject({ collectionID: before.collectionID, collection_name: names.renamed, status: { error_code: 'Success' } });
      expect(await client.hasCollection({ collection_name: names.original })).toMatchObject({ value: false, status: { error_code: 'Success' } });

      const renamed = createMilvusHybridIndex({ ...options, collection: names.renamed, createIfMissing: false });
      try {
        await renamed.ensureReady();
        await vi.waitFor(async () => {
          const results = await renamed.hybridSearch([1, 0, 0, 0], 'spectroscope', scopeFor([savedPoint.id]));
          expect(results.map(row => row.chunkKey)).toEqual([savedPoint.id]);
        }, { timeout: 5000 });
      } finally { await renamed.close(); }
    } finally { await original.close(); }
  });
});
