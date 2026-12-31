// Test deployment requires both recipients. Other environments may leave mentions disabled.
const { APP_ENV, SERVICE_ROLE, PROVIDER_BALANCE_MENTION_USER_IDS, WORKER_QUEUES } = process.env;
if (APP_ENV === 'test' && SERVICE_ROLE === 'worker') {
  const ids = (PROVIDER_BALANCE_MENTION_USER_IDS ?? '').split(',').map(id => id.trim());
  if (ids.length !== 2 || new Set(ids).size !== 2 || ids.some(id => !/^ou_[0-9a-f]{32}$/.test(id))) {
    throw new Error('TEST_PROVIDER_ALERT_RECIPIENTS_INVALID');
  }
  if (WORKER_QUEUES && !WORKER_QUEUES.split(',').includes('maintenance')) {
    throw new Error('TEST_MAINTENANCE_QUEUE_MISSING');
  }
  for (const key of ['HUAHUO_MESSAGE_URL', 'DATAXAPI_KEY', 'JUSTONE_API_TOKEN', 'TIKHUB_API_TOKEN']) {
    if (!process.env[key]?.trim()) throw new Error('TEST_PROVIDER_ALERT_CONFIGURATION_MISSING');
  }
}
