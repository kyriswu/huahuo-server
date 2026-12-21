const runsGeneration = !process.env.WORKER_QUEUES || process.env.WORKER_QUEUES.split(',').includes('generation');
if (runsGeneration && process.env.SERVICE_ROLE === 'worker' && process.env.ASSET_GRAPH_ENABLED === 'true' && process.env.ASSET_GRAPH_COMPUTE !== 'false') {
  for (const key of ['MANTICORE_URL','MANTICORE_TOKEN','RAG_EMBEDDING_BASE_URL','RAG_EMBEDDING_API_KEY']) {
    if (!process.env[key]?.trim()) process.exitCode = 1;
  }
}
