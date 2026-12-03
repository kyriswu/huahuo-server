const code = process.env.TEST_SMS_FIXED_CODE;
if (code && (process.env.SERVICE_ROLE !== 'api-server'
  || process.env.APP_ENV !== 'test'
  || !/^[0-9]{6}$/.test(code)
  || !process.env.HUAHUO_MESSAGE_URL?.trim())) {
  throw new Error('TEST_SMS_FIXED_CODE_CONFIG_INVALID');
}
if (process.env.SERVICE_ROLE === 'api-server'
  && process.env.APP_PUBLIC_BASE_URL?.replace(/\/$/, '') === 'https://test-api.hzkeyouxiang.cn'
  && !code) {
  throw new Error('TEST_SMS_FIXED_CODE_REQUIRED_FOR_THIS_RELEASE');
}
