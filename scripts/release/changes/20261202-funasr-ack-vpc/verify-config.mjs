const { SERVICE_ROLE, APP_ENV, FUNASR_COMPUTE_PROVIDER, FUNASR_ACK_SCALING_ENABLED } = process.env;
const mode = process.env.FUNASR_ACK_ENDPOINT_MODE?.trim();

if (mode && (SERVICE_ROLE !== 'worker' || (mode !== 'public' && mode !== 'vpc'))) {
  throw new Error('FUNASR_ACK_ENDPOINT_CONFIG_INVALID');
}
if (mode === 'vpc' && (APP_ENV !== 'test' || FUNASR_COMPUTE_PROVIDER?.trim() !== 'ack-cpu'
  || FUNASR_ACK_SCALING_ENABLED?.trim() !== 'true')) {
  throw new Error('FUNASR_ACK_VPC_REQUIRES_TEST_SCALING');
}
