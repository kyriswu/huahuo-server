import { execFileSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { Agent, request } from 'node:https';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { env } from './helpers.js';

export const searchPath='/internal/v1/world/search';
export const citationPath='/internal/v1/world/citations/read';

export async function testPort() {
  const server=createServer().listen(0,'127.0.0.1');
  await once(server,'listening');
  const address=server.address();
  if (!address || typeof address==='string') throw Error('ISOLATED_PORT_REQUIRED');
  await new Promise<void>(resolve=>server.close(()=>resolve()));
  return address.port;
}

// A one-day test CA. All client leaves deliberately share a subject.
export async function worldTlsFixture() {
  const url=process.env.TEST_MANTICORE_URL;
  if (!url || !/^http:\/\/127\.0\.0\.1:\d+$/.test(url)) throw Error('TEST_MANTICORE_LOOPBACK_REQUIRED');
  const port=await testPort();
  const directory=mkdtempSync(join(tmpdir(),'huahuo-world-mtls-'));
  const agents=new Map<string,Agent>();
  const close=()=>{
    for (const agent of agents.values()) agent.destroy();
    rmSync(directory,{recursive:true,force:true});
  };
  try {
    const file=(path:string)=>join(directory,path);
    const openssl=(...args:string[])=>execFileSync('openssl',args,{cwd:directory,stdio:'pipe'});
    const read=(name:string)=>readFileSync(file(name));
    writeFileSync(file('test.cnf'),[
      '[req]','distinguished_name=dn','[dn]','[ca]','basicConstraints=critical,CA:TRUE',
      'keyUsage=critical,keyCertSign,cRLSign','[server]','basicConstraints=critical,CA:FALSE',
      'subjectAltName=IP:127.0.0.1','extendedKeyUsage=serverAuth','[client]',
      'basicConstraints=critical,CA:FALSE','extendedKeyUsage=clientAuth',
    ].join('\n')+'\n');
    const key=(name:string)=>openssl('ecparam','-name','prime256v1','-genkey','-noout','-out',name+'-key.pem');
    key('ca');
    openssl('req','-x509','-sha256','-new','-key','ca-key.pem','-days','1','-config','test.cnf','-extensions','ca',
      '-subj','/CN=World test CA','-out','clients-ca.pem');
    const ca=read('clients-ca.pem');
    let serial=1;
    function issue(name:string) {
      const role=name==='server'?'server':'client';
      key(name);
      openssl('req','-new','-sha256','-config','test.cnf','-key',name+'-key.pem','-subj','/CN='+role,'-out','leaf.csr');
      openssl('x509','-req','-sha256','-in','leaf.csr','-CA','clients-ca.pem','-CAkey','ca-key.pem','-set_serial',
        String(++serial),'-days','1','-extfile','test.cnf','-extensions',role,'-out',name+'.pem');
      const cert=read(name+'.pem');
      if (role==='client') agents.set(name,new Agent({ca,cert,key:read(name+'-key.pem'),keepAlive:true}));
      return new X509Certificate(cert).fingerprint256;
    }
    issue('server');
    const grants=[
      {workload:'reader',platforms:['douyin'],fingerprints:[issue('reader'),issue('renewed')]},
      {workload:'research',platforms:['bilibili','douyin'],fingerprints:[issue('research')],allowJev:true},
    ];
    issue('unknown');
    agents.set('anonymous',new Agent({ca}));
    writeFileSync(file('workloads.json'),JSON.stringify(grants));
    const flags={...env,WORLD_SEARCH_ENABLED:'true',WORLD_SEARCH_MTLS_ENABLED:'true',
      WORLD_SEARCH_MTLS_DIR:directory,WORLD_SEARCH_MTLS_PORT:String(port),
      WORLD_SEARCH_MANTICORE_URL:url,WORLD_SEARCH_MANTICORE_TOKEN:process.env.TEST_MANTICORE_READER};
    const post=(identity:string,path:string,input:unknown,headers:Record<string,string>={})=>
      new Promise<{status:number;body:string;cache?:string}>((resolve,reject)=>{
        const req=request({agent:agents.get(identity),host:'127.0.0.1',port,method:'POST',path,
          headers:{'content-type':'application/json',...headers},signal:AbortSignal.timeout(5000)},res=>{
          let body='';
          res.setEncoding('utf8');
          res.on('data',data=>{body+=data;});
          res.once('error',reject);
          res.once('end',()=>resolve({status:res.statusCode!,body,cache:res.headers['cache-control']}));
        });
        req.once('error',reject);
        req.end(typeof input==='string'?input:JSON.stringify(input));
      });
    return {flags,post,close};
  } catch (error) { close(); throw error; }
}
