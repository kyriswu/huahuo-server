const role=process.env.SERVICE_ROLE;
if (role==='api-server'||role==='worker') {
  const endpoint=process.env.MANTICORE_URL;
  const token=process.env.MANTICORE_TOKEN;
  try {
    const url=new URL(endpoint);
    if (!/^[a-f0-9]{64}$/.test(token??'') || url.username || url.password || url.search || url.hash
      || !['https:','http:'].includes(url.protocol)
      || url.pathname!=='/') process.exitCode=1;
  } catch {process.exitCode=1;}
}
