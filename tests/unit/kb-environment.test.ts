import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config/config.js';
import { snapshotForSource } from '../../src/modules/kb/profile.js';
import { config, env } from '../helpers.js';

const examples = ['.env.example', '.env.compose.local.example', '.env.compose.cloud.example', '.env.host.example',
  'specs/backend-plan/examples/.env.compose.local.example', 'specs/backend-plan/examples/.env.compose.cloud.example'];
const contract = {
  RAG_EMBEDDING_MODEL: 'qwen3.7-text-embedding-flash', RAG_EMBEDDING_DIMENSIONS: '1024', RAG_EMBEDDING_PROFILE: 'qwen3.7-text-embedding-flash-1024-fp16',
  KB_CONTENT_ASSET_HYBRID_COLLECTION: 'huahuo_kb_content_asset_hybrid_chunks',
  KB_DOCUMENT_KEYWORD_COLLECTION: 'huahuo_kb_keyword_chunks',
};
const retired = new Set(['BILLING_POLICY_VERSION','TAG_EXTRACTOR_PROVIDER','MAX_UPLOAD_BYTES','STORAGE_QUOTA_BYTES',
  'RAG_TOKENIZER_PATH','RAG_TOKENIZER_CONFIG_PATH','RAG_TOKENIZER_MAX_INPUT_TOKENS','RAG_INGESTION_ENABLED','RAG_MAX_SOURCE_BYTES','RAG_DOWNLOAD_TIMEOUT_MS','TASK_MAX_ATTEMPTS',
  'TOOL_TOKEN_SECRET','INTERNAL_API_BASE_URL','TOOLS_PUBLIC_BASE_URL','MILVUS_BM25_ANALYZER',
  'MILVUS_SEARCH_CONCURRENCY','RAG_DENSE_CANDIDATES','RAG_BM25_CANDIDATES','RAG_HYBRID_CANDIDATES','RAG_RRF_K',
  'RAG_INGEST_BATCH_SIZE','RAG_INDEX_CONCURRENCY','RAG_EMBEDDING_TIMEOUT_MS','RAG_EMBEDDING_MAX_RETRIES',
  'RAG_RERANK_TIMEOUT_MS','RAG_NOTE_RERANK_BUDGET_MS','RAG_PLAIN_TEXT_MAX_CHARS','KB_NOTE_INDEXING_ENABLED']);
describe('knowledge deployment configuration contract', () => {
  it.each(examples)('%s uses the same model, tokenizer and business targets', file => {
    const entries = readFileSync(file, 'utf8').split('\n').filter(line => /^[A-Z_]+=/.test(line)).map(line => {
      const at = line.indexOf('='); return [line.slice(0, at), line.slice(at + 1)] as const;
    });
    const env = Object.fromEntries(entries);
    expect(new Set(entries.map(([key]) => key)).size, 'duplicate environment keys').toBe(entries.length);
    for (const [key, value] of Object.entries(contract)) {
      expect(env[key], key).toBe(value);
      expect(entries.filter(([name]) => name === key), key).toHaveLength(1);
    }
    expect(Object.keys(env).some(key => key === 'MILVUS_COLLECTION' || key === 'RAG_INDEX_BUILD_ID'
      || key === 'RAG_EMBEDDING_SEND_DIMENSIONS' || retired.has(key)
      || /^(?:MANUAL_TEXT_|RAG_CHILD_|RAG_PARENT_|DOCUMENT_PARSER_|DOCUMENT_EXTRACTION_|TASK_RETRY_|WORKER_CONCURRENCY_)/.test(key))).toBe(false);
  });

  it('uses the business-specific layout and collection for each source', () => {
    const settings = config();
    const asset = snapshotForSource(settings, 'content_asset', 'markdown');
    const document = snapshotForSource(settings, 'file', 'markdown');
    expect(asset.mode).toBe('hybrid');
    expect(document.mode).toBe('keyword');
    const { accountScope, assetMetadata, indexLayout, pointIdentityHash } = asset;
    expect({accountScope,assetMetadata,indexLayout}).toEqual({accountScope:true,assetMetadata:true,indexLayout:'sparse-v1'});
    expect(asset.target.collection).toBe(settings.kb.contentAssetCollection);
    expect(asset.configHash).not.toBe(pointIdentityHash);
    expect(document.target.collection).toBe(settings.kb.documentCollection);
    expect(snapshotForSource(settings, 'text', 'markdown')).toEqual(document);
  });

  it.each([['content_asset','sparse-v1'],['file','bm25'],['text','sparse-v1']] as const)(
    'keeps %s index identities stable under execution tuning (%s)', (sourceType, layout) => {
      const settings = config();
      settings.kb.indexLayout = layout;
      const prior = snapshotForSource(settings, sourceType, 'markdown');
      const indexing = {batchSize: 3, concurrency: 4, timeoutMs: 12_000, maxRetries: 1};
      Object.assign(settings.rag, {
        embeddingBatchSize: indexing.batchSize, indexingConcurrency: indexing.concurrency,
        embeddingTimeoutMs: indexing.timeoutMs, embeddingMaxRetries: indexing.maxRetries,
      });
      const tuned = snapshotForSource(settings, sourceType, 'markdown');
      expect(tuned.indexing).toEqual(indexing);
      expect(tuned.configHash).toBe(prior.configHash);
      expect(tuned.pointIdentityHash ?? tuned.configHash).toBe(prior.pointIdentityHash ?? prior.configHash);
    },
  );

  it('changes the identity when the model or document layout changes', () => {
    const settings = config();
    const asset = snapshotForSource(settings, 'content_asset', 'markdown');
    const document = snapshotForSource(settings, 'file', 'markdown');
    settings.rag.embeddingModel = 'different-model';
    const newModel = snapshotForSource(settings, 'content_asset', 'markdown');
    expect(newModel.configHash).not.toBe(asset.configHash);
    expect(newModel.pointIdentityHash).not.toBe(asset.pointIdentityHash);
    settings.kb.indexLayout = 'sparse-v1';
    expect(snapshotForSource(settings, 'file', 'markdown').configHash).not.toBe(document.configHash);
  });

  it('uses the configured physical asset collection name and accepts a token over TLS', () => {
    const settings = loadConfig('worker', {
      ...env, KB_CONTENT_ASSET_HYBRID_COLLECTION: 'existing_assets',
      MILVUS_ADDRESS: 'milvus.example.test:19530', MILVUS_TOKEN: 'test-key',
    });
    expect(snapshotForSource(settings, 'content_asset', 'markdown').target.collection).toBe('existing_assets');
    expect(settings.milvus).toMatchObject({ token: 'test-key', tls: true });
    expect(() => loadConfig('worker', { ...env, MILVUS_TOKEN: 'test-key', MILVUS_TLS: 'false' }))
      .toThrow('INVALID_CONFIG:MILVUS_TOKEN');
  });
});
