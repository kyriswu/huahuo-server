const role = process.env.SERVICE_ROLE;
if (role === 'api-server' || role === 'worker') {
  if ((process.env.VOICEPRINT_ASR_ENABLED?.trim() || 'false') !== 'false' || process.env.VOICEPRINT_BASE_URL?.trim()) {
    throw new Error('VOICEPRINT_ROLLOUT_REQUIRES_DISABLED_ENTRYPOINTS');
  }
}
