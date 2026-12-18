try {
  const url=new URL(process.env.MANTICORE_URL);
  const token=process.env.MANTICORE_TOKEN;
  for (const table of ['huahuo_file_document_chunks_v1','huahuo_file_document_short_v1']) {
    const response=await fetch(new URL('/search',url),{
      method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},
      body:JSON.stringify({table,query:{equals:{user_id:'00000000-0000-0000-0000-000000000000'}},limit:1,_source:['document_id']}),
      signal:AbortSignal.timeout(5000),
    });
    const value=await response.json();
    if(!response.ok || value.error || value.timed_out || !Array.isArray(value.hits?.hits) || value.hits.hits.length)
      throw new Error('MANTICORE_DEPENDENCY_UNAVAILABLE');
  }
} catch {process.exitCode=1;}
