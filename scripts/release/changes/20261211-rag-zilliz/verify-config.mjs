const env = process.env;
if (['api-server', 'worker'].includes(env.SERVICE_ROLE)) {
  const embedding = URL.parse(env.RAG_EMBEDDING_BASE_URL ?? '');
  if (env.APP_ENV !== 'test' || env.RAG_PROVIDER_MODE !== 'live'
    || !/^in[0-9]+-[a-f0-9]+\.ali-cn-beijing\.vectordb\.zilliz\.com\.cn:19530$/u.test(env.MILVUS_ADDRESS ?? '')
    || !/^[!-~]+$/u.test(env.MILVUS_TOKEN ?? '')
    || (env.MILVUS_DATABASE || 'default') !== 'default'
    || (env.MILVUS_TLS || 'true') !== 'true' || (env.MILVUS_CREATE_IF_MISSING || 'false') !== 'false'
    || env.KB_CONTENT_ASSET_HYBRID_COLLECTION !== 'huahuo_kb_content_asset_hybrid_chunks'
    || !embedding || embedding.protocol !== 'https:'
    || !/^ws-[a-z0-9-]+-vpc-[a-z0-9-]+\.cn-beijing\.maas\.aliyuncs\.com$/u.test(embedding.hostname)
    || embedding.pathname !== '/api/v1' || embedding.username || embedding.password || embedding.search || embedding.hash || embedding.port
    || !/^sk-[!-~]+$/u.test(env.RAG_EMBEDDING_API_KEY ?? '')) {
    process.exitCode = 1;
  }
}
