const roles = new Set(['worker', 'scheduler', 'api-server', 'admin']);
if (roles.has(process.env.SERVICE_ROLE)
    && (process.env.APP_ENV !== 'test'
      || process.env.PROCESSING_NODE_DOCUMENT_ACK_ENABLED !== 'true'
      || process.env.PROCESSING_NODE_DOCUMENT_ACK_CONCURRENCY !== '4')) {
  throw new Error('TEST_DOCUMENT_CPU_PROFILE_REQUIRED');
}
