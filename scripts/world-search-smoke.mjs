// Synthetic known query only. No App credentials or database access are needed.
import { readFileSync } from 'node:fs';
import { Agent,request } from 'node:https';
import { join } from 'node:path';

async function smoke() {
  const url=new URL(process.env.WORLD_SEARCH_ORIGIN);
  const dir=process.env.WORLD_SEARCH_CLIENT_DIR;
  const query=process.env.WORLD_SEARCH_SMOKE_QUERY?.trim();
  if (!dir || !query || url.protocol!=='https:' || url.pathname!=='/' || url.username || url.password
      || url.search || url.hash) throw new Error();
  const read=name=>readFileSync(join(dir,name));
  const agent=new Agent({ca:read('server-ca.pem'),cert:read('client.pem'),key:read('client-key.pem'),
    keepAlive:true,rejectUnauthorized:true});
  const signal=AbortSignal.timeout(10000);
  const post=(path,body)=>new Promise((resolve,reject)=>{
    const req=request(new URL('/internal/v1/world/'+path,url),{agent,signal,method:'POST',
      headers:{'content-type':'application/json'}},res=>{
      if (res.statusCode!==200) {
        res.resume();
        reject(new Error('HTTP_'+res.statusCode));
        return;
      }
      let text='';
      res.setEncoding('utf8');
      res.on('data',chunk=>{
        text+=chunk;
        if (text.length>256*1024) res.destroy(new Error());
      });
      res.once('error',reject);
      res.once('end',()=>{
        try { resolve(JSON.parse(text).data); } catch (err) { reject(err); }
      });
    });
    req.once('error',reject);
    req.end(JSON.stringify(body));
  });
  try {
    const result=await post('search',{query,strategy:'direct',limit:1});
    if (result.status!=='ok' || result.executedStrategy!=='direct') throw new Error('NO_COMPLETE_HIT');
    const evidence=result.items[0].evidence[0];
    const back=await post('citations/read',evidence.citation);
    if (!back?.text || back.text!==evidence.text ||
        !Object.entries(evidence.citation).every(([key,value])=>back[key]===value)) throw new Error('CITATION_MISMATCH');
    console.log('PASS world search and citation');
  } finally { agent.destroy(); }
}

try { await smoke(); }
catch (error) {
  const reason=/^(HTTP_\d{3}|NO_COMPLETE_HIT|CITATION_MISMATCH)$/.test(error.message)?error.message:'CONNECTION_OR_CONFIG';
  console.error('FAIL world search',reason);
  process.exitCode=1;
}
