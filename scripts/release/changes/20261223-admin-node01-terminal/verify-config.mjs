if (process.env.SERVICE_ROLE === 'admin') {
  const role = process.env.ALIBABA_CLOUD_ROLE_ARN ?? '';
  const account = /^acs:ram::(\d{10,20}):role\//u.exec(role)?.[1];
  if (process.env.APP_ENV !== 'test' || process.env.ADMIN_NODE01_TERMINAL_ENABLED !== 'true'
    || !account || role !== `acs:ram::${account}:role/huahuo-admin-test-node01-terminal`
    || process.env.ALIBABA_CLOUD_OIDC_PROVIDER_ARN !== `acs:ram::${account}:oidc-provider/ack-rrsa-c9a2fc630daa742ee85b5d0e2e7bbbaac`
    || process.env.ALIBABA_CLOUD_OIDC_TOKEN_FILE !== '/var/run/secrets/ack.alibabacloud.com/rrsa-tokens/token') {
    console.error('NODE01_TERMINAL_CONFIG_INVALID');
    process.exitCode = 1;
  }
}
