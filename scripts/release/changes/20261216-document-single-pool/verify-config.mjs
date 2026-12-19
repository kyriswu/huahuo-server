const { APP_ENV, SERVICE_ROLE, PROCESSING_NODE_DOCUMENT_ACK_ENABLED, PROCESSING_NODES_CLOUD_CONTROL_ENABLED,
  PROCESSING_NODE_DOCUMENT_ACK_REGION_ID, PROCESSING_NODE_DOCUMENT_ACK_CLUSTER_ID, PROCESSING_NODE_DOCUMENT_ACK_POOL_ID,
  PROCESSING_NODE_DOCUMENT_ACK_ENDPOINTS, FUNASR_ACK_NODE_POOL_ID, FUNASR_ACK_BASE_URL } = process.env;

if (SERVICE_ROLE === 'migrate') process.exit(0);

const doclingEndpoints = [
  'http://docling-cpu.ns-applications.svc.cluster.local:8000',
  'http://docling-cpu-elastic.ns-applications.svc.cluster.local:8000',
];
const configuredEndpoints = PROCESSING_NODE_DOCUMENT_ACK_ENDPOINTS?.split(',').map(value => new URL(value.trim()).origin);
if (APP_ENV !== 'test' || PROCESSING_NODE_DOCUMENT_ACK_ENABLED !== 'true'
  || PROCESSING_NODE_DOCUMENT_ACK_REGION_ID !== 'cn-beijing'
  || PROCESSING_NODE_DOCUMENT_ACK_CLUSTER_ID !== 'c9a2fc630daa742ee85b5d0e2e7bbbaac'
  || PROCESSING_NODE_DOCUMENT_ACK_POOL_ID !== 'np88e1aa27b0e7416e93ff35ad9ce80ef5'
  || configuredEndpoints?.length !== doclingEndpoints.length
  || !doclingEndpoints.every(endpoint => configuredEndpoints.includes(endpoint))) {
  throw new Error('DOCUMENT_ACK_SINGLE_POOL_CONFIG_INVALID');
}

if (SERVICE_ROLE === 'worker' && (PROCESSING_NODES_CLOUD_CONTROL_ENABLED !== 'true'
  || FUNASR_ACK_NODE_POOL_ID !== 'npc2b2a0a99b064905975471a4d8282d11'
  || FUNASR_ACK_BASE_URL !== 'http://funasr-cpu.ns-applications.svc.cluster.local:8000')) {
  throw new Error('BUSINESS_ACK_POOLS_NOT_READY');
}
