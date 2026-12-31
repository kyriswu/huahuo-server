// This release reuses the existing test credentials. Validate presence only.
const { APP_ENV, SERVICE_ROLE } = process.env;
if (APP_ENV === 'test' && SERVICE_ROLE === 'worker') {
  for (const key of ['DATAXAPI_KEY', 'JUSTONE_API_TOKEN', 'TIKHUB_API_TOKEN', 'HUAHUO_MESSAGE_URL']) {
    if (!process.env[key]?.trim()) throw new Error('TEST_COLLECTION_CONFIGURATION_MISSING');
  }
}
