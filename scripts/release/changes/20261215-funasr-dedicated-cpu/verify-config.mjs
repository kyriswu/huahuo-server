if (process.env.SERVICE_ROLE === 'worker') {
  const read = (key) => process.env[key]?.trim();
  const provider = read('FUNASR_COMPUTE_PROVIDER');
  const pool = read('FUNASR_ACK_NODE_POOL_ID');
  const primaryDocumentPool = read('PROCESSING_NODE_DOCUMENT_ACK_NODE_POOL_ID');
  const elasticDocumentPool = read('PROCESSING_NODE_DOCUMENT_ACK_ELASTIC_NODE_POOL_ID');

  if (read('APP_ENV') !== 'test' || read('FUNASR_ACK_SCALING_ENABLED') !== 'true'
    || (provider !== 'ack-cpu' && !(provider === 'acs' && read('FUNASR_COMPUTE_FALLBACK') === 'ack-cpu'))
    || read('FUNASR_ACK_ENDPOINT_MODE') !== 'vpc'
    || read('FUNASR_ACK_BASE_URL') !== 'http://funasr-cpu.ns-applications.svc.cluster.local:8000') {
    throw new Error('FUNASR_ACK_WORKER_CONFIG_INVALID');
  }
  if (!/^np[a-z0-9]{8,62}$/u.test(pool ?? '') || !primaryDocumentPool
    || pool === primaryDocumentPool || pool === elasticDocumentPool) {
    throw new Error('FUNASR_ACK_DEDICATED_POOL_REQUIRED');
  }
}
