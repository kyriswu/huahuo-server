const { SERVICE_ROLE: role, FUNASR_COMPUTE_PROVIDER: provider } = process.env;
if (role === 'admin' && process.env.STORAGE_DRIVER === 'aliyun-oss') {
  const required = ['STORAGE_ALIYUN_OSS_ENDPOINT', 'STORAGE_ALIYUN_OSS_BUCKET', 'ALIYUN_RAM_ACCESS_KEY_ID', 'ALIYUN_RAM_ACCESS_KEY_SECRET'];
  if (required.some(key => !process.env[key]?.trim())) throw new Error('BANNER_OSS_CONFIGURATION_REQUIRED');
  const endpoint = URL.parse(process.env.STORAGE_ALIYUN_OSS_PUBLIC_ENDPOINT || process.env.STORAGE_ALIYUN_OSS_ENDPOINT);
  if (endpoint?.protocol !== 'https:' || endpoint.hostname.includes('-internal.') || endpoint.username || endpoint.password) {
    throw new Error('BANNER_OSS_PUBLIC_ENDPOINT_INVALID');
  }
}
const apiOnly = ['FUNASR_CALLBACK_SECRET', 'FUNASR_TASK_CREDITS'];
const workerOnly = ['FUNASR_API_TOKEN', 'FUNASR_COMPUTE_CALLBACK_ORIGIN', 'FUNASR_COMPUTE_KUBE_TOKEN_FILE',
  'FUNASR_COMPUTE_KUBE_CLIENT_CERTIFICATE_FILE', 'FUNASR_COMPUTE_KUBE_CLIENT_KEY_FILE'];
const unexpected = [
  ...(role === 'api-server' ? [] : apiOnly),
  ...(role === 'worker' ? [] : workerOnly),
];
if (unexpected.some(key => process.env[key]?.trim())
  || (role !== 'api-server' && role !== 'worker' && provider?.trim())) {
  throw new Error('FUNASR_CONFIG_WRONG_ROLE');
}

const outlineUrl = process.env.RECORDING_OUTLINE_SERVICE_URL?.trim();
const outlineToken = process.env.RECORDING_OUTLINE_SERVICE_TOKEN?.trim();
if ((role !== 'worker' && (outlineUrl || outlineToken)) || Boolean(outlineUrl) !== Boolean(outlineToken)) {
  throw new Error('RECORDER_SERVICE_CONFIG_INVALID');
}

// No network or secret output. Exact endpoint provenance is checked privately before rollout.
const messageUrl = process.env.HUAHUO_MESSAGE_URL?.trim();
if (role === 'api-server' && process.env.APP_ENV === 'test') {
  const url = URL.parse(messageUrl ?? '');
  if (url?.origin !== 'http://huahuo-auth.ns-applications.svc.cluster.local:8080'
    || url.href !== url.origin + url.pathname
    || !/^\/hooks\/v1\/huahuo-server\/[A-Za-z0-9_-]{43}\/elon\/messages$/.test(url.pathname)) {
    throw new Error('AUTH_NOTIFICATION_CONFIGURATION_REQUIRED');
  }
} else if (messageUrl) throw new Error('AUTH_NOTIFICATION_CONFIG_WRONG_ROLE');
