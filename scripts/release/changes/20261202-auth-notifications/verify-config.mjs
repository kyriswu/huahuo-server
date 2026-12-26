const { SERVICE_ROLE: role } = process.env;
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
