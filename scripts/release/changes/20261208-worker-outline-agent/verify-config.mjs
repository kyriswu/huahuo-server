if (['api-server','worker'].includes(process.env.SERVICE_ROLE)) {
  const origin = URL.parse(process.env.HUAHUO_AGENT_BASE_URL ?? '');
  if (!origin || !['http:', 'https:'].includes(origin.protocol) || origin.pathname !== '/'
      || origin.username || origin.password || origin.search || origin.hash) {
    throw new Error('OUTLINE_AGENT_ORIGIN_REQUIRED');
  }
}
