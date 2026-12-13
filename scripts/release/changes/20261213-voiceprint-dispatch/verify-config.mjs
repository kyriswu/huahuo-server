if (process.env.SERVICE_ROLE === 'worker') {
  for (const key of ['VOICEPRINT_ENROLLMENT_WEIGHT', 'VOICEPRINT_DISPATCH_CONCURRENCY']) {
    const raw = process.env[key]?.trim();
    if (!raw) continue;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < 1 || value > 32) throw new Error('INVALID_VOICEPRINT_DISPATCH_CONFIGURATION');
  }
}
