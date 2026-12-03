const token = process.env.JUSTONE_API_TOKEN;
if (process.env.SERVICE_ROLE === 'worker') {
  if (!token || /\s/.test(token) || /^(?:REPLACE_WITH_|YOUR_|<)/i.test(token)) {
    throw new Error('INVALID_CONFIG:JUSTONE_API_TOKEN');
  }
} else if (token) {
  throw new Error('UNEXPECTED_CONFIG:JUSTONE_API_TOKEN');
}
