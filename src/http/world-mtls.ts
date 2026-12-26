import { X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { join } from 'node:path';
import { TLSSocket } from 'node:tls';
import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { Counter } from '@prometheus-io/client';
import type { FastifyInstance } from 'fastify';
import type { AppConfig } from '../config/config.js';
import { platforms } from '../modules/collection-config/plan.js';
import type { WorldPrincipal } from '../modules/external-world/search/contracts.js';
import { worldPaths, type VerifyWorldWorkload } from '../modules/external-world/search/internal-routes.js';
import { INTERNAL_API_PREFIX } from './internal-api.js';

const grants = Type.Array(Type.Object({
  workload: Type.String({pattern:'^[a-z][a-z0-9._-]{0,62}$'}),
  platforms: Type.Array(Type.Union(platforms.map(p=>Type.Literal(p))),{
    minItems:1,maxItems:platforms.length,uniqueItems:true,
  }),
  allowJev: Type.Optional(Type.Boolean()),
  fingerprints: Type.Array(Type.String({pattern:'^(?:[a-fA-F0-9]{64}|(?:[a-fA-F0-9]{2}:){31}[a-fA-F0-9]{2})$'}),
    {minItems:1,maxItems:4}),
},{additionalProperties:false}),{minItems:1,maxItems:128});

const normalize = (value:string) => value.replaceAll(':','').toUpperCase();

export function worldGrants(value:unknown) {
  const invalid = () => new Error('INVALID_CONFIG:WORLD_SEARCH_MTLS_GRANTS');
  if (!Value.Check(grants,value)) throw invalid();
  const names = new Set<string>();
  const byFingerprint = new Map<string,WorldPrincipal>();
  for (const entry of value) {
    if (names.has(entry.workload)) throw invalid();
    names.add(entry.workload);
    const principal = Object.freeze({workload:entry.workload,platforms:Object.freeze([...entry.platforms]),
      allowJev:entry.allowJev===true});
    for (const fp of entry.fingerprints) {
      const key=normalize(fp);
      if (byFingerprint.has(key)) throw invalid();
      byFingerprint.set(key,principal);
    }
  }
  return (fingerprint:string) => byFingerprint.get(normalize(fingerprint));
}

type Settings = NonNullable<AppConfig['worldSearchMtls']>;
const paths = new Set(Object.values(worldPaths).map(path=>INTERNAL_API_PREFIX+path));

function credentials(directory:string) {
  try {
    const read = (name:string) => readFileSync(join(directory,name));
    const ca=read('clients-ca.pem'), cert=read('server.pem'), key=read('server-key.pem');
    const leaf = new X509Certificate(cert);
    const issuer = new X509Certificate(ca);
    if (!issuer.ca || !validNow(issuer) || leaf.ca || !validNow(leaf)) throw new Error();
    return {ca,cert,key,policy:JSON.parse(read('workloads.json').toString('utf8')) as unknown};
  } catch {
    throw new Error('INVALID_CONFIG:WORLD_SEARCH_MTLS_FILES');
  }
}

function validNow(cert:X509Certificate) {
  const now=Date.now();
  return cert.validFromDate.getTime()<=now && now<cert.validToDate.getTime();
}

// Only sockets accepted by this listener can supply a workload. A second connection to
// the ordinary business port, including a proxy forwarding certificate headers, cannot.
export function createWorldMtls(settings:Settings) {
  const {policy,...tls}=credentials(settings.directory);
  const grant = worldGrants(policy);
  const connections = new WeakSet<TLSSocket>();
  const server = createServer({...tls,requestCert:true,rejectUnauthorized:true,minVersion:'TLSv1.2',
    handshakeTimeout:5000,requestTimeout:15000,headersTimeout:10000,keepAliveTimeout:5000});
  server.setTimeout(20000);
  server.on('secureConnection',socket=>{
    socket.disableRenegotiation();
    if (socket.authorized) connections.add(socket);
  });
  const verify:VerifyWorldWorkload=async socket=>{
    if (!(socket instanceof TLSSocket) || !connections.has(socket) || !socket.authorized) return;
    const peer=socket.getPeerX509Certificate();
    if (peer && !peer.ca && validNow(peer)) return grant(peer.fingerprint256);
  };

  function attach(app:FastifyInstance) {
    const failures = new Counter({name:'world_mtls_handshake_failures_total',
      help:'Failed TLS handshakes on the dedicated world search listener.',registers:[app.metrics.registry]});
    server.on('tlsClientError',()=>failures.inc());
    server.on('request',(req,res)=>{
      res.setHeader('Cache-Control','no-store');
      if (app.lifecycle.phase!=='serving') {
        res.writeHead(503,{Connection:'close'}).end();
        return;
      }
      // Never expose other internal routes (including the trusted-scope APIs) to this network.
      if (req.method!=='POST' || !req.url || !paths.has(req.url.split('?',1)[0]!)) {
        res.writeHead(404,{Connection:'close'}).end();
        return;
      }
      app.routing(req,res);
    });
    let opening:Promise<void>|undefined;
    app.lifecycle.onDrain(async()=>{
      // Stop can race listen() while Node is still resolving the bind address.
      await opening?.catch(()=>undefined);
      if (server.listening) await new Promise<void>((resolve,reject)=>{
        server.close(error=>error ? reject(error) : resolve());
      });
    });
    app.addHook('onReady',async()=>{
      if (app.lifecycle.phase!=='serving') throw new Error('WORLD_SEARCH_START_CANCELLED');
      opening=new Promise<void>((resolve,reject)=>{
        server.once('error',reject);
        server.listen({host:settings.host,port:settings.port},()=>{
          server.off('error',reject);
          resolve();
        });
      });
      await opening;
    });
  }
  return {verify,attach};
}
