const role = process.env.SERVICE_ROLE;
if (role === 'api-server' || role === 'worker') {
  const asrEnabled = process.env.VOICEPRINT_ASR_ENABLED?.trim() || 'false';
  if (asrEnabled !== 'false' || (role === 'api-server' && process.env.VOICEPRINT_BASE_URL?.trim())) {
    process.exitCode = 1;
  }
}
