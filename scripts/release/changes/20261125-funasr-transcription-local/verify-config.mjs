const { SERVICE_ROLE: role, FUNASR_COMPUTE_PROVIDER: provider } = process.env;
const ackTarget = ['FUNASR_ACK_REGION_ID', 'FUNASR_ACK_CLUSTER_ID', 'FUNASR_ACK_NODE_POOL_ID', 'FUNASR_ACK_BASE_URL'];
const apiOnly = ['FUNASR_CALLBACK_SECRET', 'FUNASR_TASK_CREDITS'];
const workerOnly = ['FUNASR_API_TOKEN', 'FUNASR_COMPUTE_CALLBACK_ORIGIN', 'FUNASR_COMPUTE_KUBE_TOKEN_FILE',
  'FUNASR_COMPUTE_KUBE_CLIENT_CERTIFICATE_FILE', 'FUNASR_COMPUTE_KUBE_CLIENT_KEY_FILE',
  ...ackTarget, 'FUNASR_ACK_SUBMISSION_CONCURRENCY'];
const unexpected = [
  ...(role === 'api-server' ? [] : apiOnly),
  ...(role === 'worker' ? [] : workerOnly),
];
if (unexpected.some(key => process.env[key]?.trim())
  || (role !== 'api-server' && role !== 'worker' && provider?.trim())) {
  throw new Error('FUNASR_CONFIG_WRONG_ROLE');
}

if (provider?.trim() === 'ack-cpu') {
  if (process.env.APP_ENV !== 'test' || process.env.FUNASR_ACK_SCALING_ENABLED?.trim() !== 'true') {
    throw new Error('FUNASR_ACK_TEST_ONLY');
  }
  const required = role === 'api-server' ? ['FUNASR_CALLBACK_SECRET'] : [...ackTarget, 'FUNASR_API_TOKEN',
    'FUNASR_COMPUTE_CALLBACK_ORIGIN', 'ALIYUN_RAM_ACCESS_KEY_ID', 'ALIYUN_RAM_ACCESS_KEY_SECRET'];
  if (required.some(key => !process.env[key]?.trim()) || (role === 'worker'
    && process.env.WORKER_QUEUES && !process.env.WORKER_QUEUES.split(',').includes('content'))) {
    throw new Error('FUNASR_ACK_CONFIG_INCOMPLETE');
  }
  const cap = process.env.FUNASR_ACK_SUBMISSION_CONCURRENCY?.trim();
  if (role === 'worker' && cap && (!/^\d+$/u.test(cap) || Number(cap) < 1 || Number(cap) > 32)) {
    throw new Error('FUNASR_ACK_CONCURRENCY_CAP_INVALID');
  }
}

const authKeys = ['HUAHUO_AUTH_URL', 'HUAHUO_AUTH_PUBLIC_ORIGIN', 'HUAHUO_AUTH_ENVIRONMENT', 'HUAHUO_AUTH_CLIENT_SECRET'];
const supplied = authKeys.filter(key => process.env[key]?.trim());
if (supplied.length && (role !== 'admin' || supplied.length !== authKeys.length || process.env.HUAHUO_AUTH_CLIENT_SECRET.length < 32)) {
  throw new Error('ADMIN_FEISHU_CONFIG_INVALID');
}
