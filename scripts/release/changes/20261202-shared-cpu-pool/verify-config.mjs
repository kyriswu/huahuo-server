// Role config validation checks the pool identity, private service and idle window.
// Only a content Worker can reconcile a configured Docling pool.
if (process.env.SERVICE_ROLE === 'worker' && process.env.PROCESSING_NODE_DOCUMENT_ACK_ENABLED?.trim() === 'true') {
  if (process.env.PROCESSING_NODES_ENABLED?.trim() === 'false'
    || process.env.PROCESSING_NODES_CLOUD_CONTROL_ENABLED?.trim() === 'false'
    || !process.env.ALIYUN_RAM_ACCESS_KEY_ID?.trim() || !process.env.ALIYUN_RAM_ACCESS_KEY_SECRET?.trim()
    || (process.env.WORKER_QUEUES && !process.env.WORKER_QUEUES.split(',').includes('content'))) {
    throw new Error('DOCUMENT_ACK_WORKER_CONFIG_INCOMPLETE');
  }
}
