import { execFile,spawn } from 'node:child_process';
import { copyFile,mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { randomInt } from 'node:crypto';
import { expect,it,vi } from 'vitest';
import { ManticoreWorldStore } from '../../src/integrations/search-index/world.js';
import { work } from '../world-search-fixture.js';
import { citationPath, searchPath, testPort, worldTlsFixture } from '../world-mtls-fixture.js';

it.skipIf(!process.env.TEST_MANTICORE_URL)('serves only verified world clients across a real API process boundary',async()=>{
  const db=new URL(process.env.TEST_DATABASE_API_URL!);
  const cache=process.env.REDIS_CACHE_URL,queue=process.env.REDIS_QUEUE_URL;
  if (db.hostname!=='127.0.0.1' || db.username!=='huahuo_api' || !/^\/huahuo_test_[a-f0-9]{32}$/.test(db.pathname)
    || ![cache,queue].every(v=>v && /^redis:\/\/127\.0\.0\.1:\d+\/1[45]$/.test(v))) throw Error('ISOLATED_DEPENDENCIES_REQUIRED');
  const port=await testPort();
  const {flags,post,close}=await worldTlsFixture();
  const writer=new ManticoreWorldStore({url:flags.WORLD_SEARCH_MANTICORE_URL,token:process.env.TEST_MANTICORE_WRITER!});
  const key=randomInt(2**44,2**45), query='privatewire'+key;
  const entries=await Promise.all([work(key,query,'抖音可引用原文'),work(key+1,query,'哔哩哔哩限定原文','bilibili')]);
  const origin='http://127.0.0.1:'+port;
  const child=spawn(process.execPath,['--import','tsx','src/entrypoints/api-server.ts'],{env:{
    PATH:process.env.PATH,...flags,DATABASE_URL:db.href,REDIS_CACHE_URL:cache,REDIS_QUEUE_URL:queue,
    PORT:String(port),HOST:'127.0.0.1',METRICS_ENABLED:'false',LOG_LEVEL:'silent',
  },stdio:['ignore','ignore','pipe']});
  let startupError='';
  child.stderr.on('data',chunk=>{startupError+=String(chunk).slice(0,500);});
  const exit=once(child,'exit');
  try {
    for (const row of entries) {
      await writer.insertBlocks(row.blocks);
      await writer.insertChunks(row.chunks);
      await writer.replaceArticle(row.head);
    }
    await vi.waitFor(async()=>{
      if (child.exitCode!==null) throw Error('API_START_FAILED '+(startupError.match(/INVALID_CONFIG:\w+/)?.[0]??''));
      const res=await fetch(origin+'/health/ready',{signal:AbortSignal.timeout(1000)});
      expect(res.status).toBe(200);
    },{timeout:15000,interval:100});
    const spoof={'x-workload':'research','x-allow-jev':'true','x-huahuo-user-id':'admin','x-forwarded-client-cert':'research'};
    const plain=await fetch(origin+searchPath,{method:'POST',headers:{...spoof,'content-type':'application/json'},
      body:JSON.stringify({query})});
    expect(plain.status).toBe(403);
    await expect(post('anonymous',searchPath,{query},spoof)).rejects.toThrow();
    for (const path of [searchPath,citationPath]) {
      const denied=await post('unknown',path,'{',spoof);
      expect(denied.status).toBe(403);
      expect(JSON.parse(denied.body).error.code).toBe('FORBIDDEN');
    }
    for (const path of ['/health/live','/internal/v1/jev/evaluate','/internal/v1/content-assets/read','/api/v1/config']) {
      expect((await post('research',path,{})).status).toBe(404);
    }
    expect((await post('reader',searchPath,{query,allowJev:true})).status).toBe(400);
    expect((await post('reader',searchPath+'?workload=research',{query})).status).toBe(400);
    const one=await post('reader',searchPath,{query},spoof);
    expect(one).toMatchObject({status:200,cache:'no-store'});
    expect(one.body).not.toContain('哔哩哔哩限定原文');
    const item=JSON.parse(one.body).data.items[0];
    expect(item.articleId).toBe(String(key));
    const citation=item.evidence[0].citation;
    expect(JSON.parse((await post('renewed',citationPath,citation)).body).data.text).toBe('抖音可引用原文');
    const dir=join(flags.WORLD_SEARCH_MTLS_DIR,'smoke');
    await mkdir(dir);
    for (const [src,dst] of [['clients-ca','server-ca'],['reader','client'],['reader-key','client-key']] as const) {
      await copyFile(join(flags.WORLD_SEARCH_MTLS_DIR,src+'.pem'),join(dir,dst+'.pem'));
    }
    const {stdout}=await promisify(execFile)(process.execPath,['scripts/world-search-smoke.mjs'],{
      env:{WORLD_SEARCH_ORIGIN:'https://127.0.0.1:'+flags.WORLD_SEARCH_MTLS_PORT,
        WORLD_SEARCH_CLIENT_DIR:dir,WORLD_SEARCH_SMOKE_QUERY:query},timeout:12000,
    });
    expect(stdout.trim()).toBe('PASS world search and citation');
    const other=await post('research',searchPath,{query,platforms:['bilibili']});
    const restricted=JSON.parse(other.body).data.items[0].evidence[0].citation;
    expect((await post('reader',citationPath,restricted,spoof)).status).toBe(404);
    expect(JSON.parse((await post('reader',searchPath,{query,platforms:['bilibili']})).body).data.items).toEqual([]);
    await writer.insertWithdrawal(key,Date.now());
    expect((await post('reader',citationPath,citation)).status).toBe(404);
    expect(JSON.parse((await post('reader',searchPath,{query})).body).data.items).toEqual([]);
    child.kill('SIGTERM');
    expect((await exit)[0]).toBe(0);
    await expect(post('reader',searchPath,{query})).rejects.toThrow();
  } finally {
    if (child.exitCode===null && !child.signalCode) { child.kill('SIGKILL'); await exit; }
    close();
  }
},30000);
