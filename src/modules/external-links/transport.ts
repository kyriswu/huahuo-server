import { lookup } from 'node:dns';
import type { LookupFunction } from 'node:net';
import ipaddr from 'ipaddr.js';
import { Agent, ProxyAgent } from 'undici';
import { probeLink } from './probe.js';
import type { LinkProbe } from './types.js';

// The cluster's CONNECT gateway enforces its own public IPv4 ACL on the
// address it actually dials. Never use a caller-supplied proxy or global agent.
export const clusterProxy = 'http://egress-proxy.net-ops:3128';

const publicLookup: LookupFunction = (host, options, done) => {
  lookup(host, {all:true}, (error, addresses) => {
    if (error) return done(error, '');
    const first = addresses[0];
    if (!first || addresses.some(a => ipaddr.process(a.address).range() !== 'unicast')) {
      return done(new Error('LINK_ADDRESS_INVALID'), '');
    }
    if (options.all) return done(null, addresses);
    done(null, first.address, first.family);
  });
};

// The proxy resolves CONNECT destinations itself. Reject unsafe local DNS
// answers for every hop as well, within the same deadline as the HTTP request.
function checkDestination(host: string, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, {once:true});
    publicLookup(host, {}, error => {
      signal.removeEventListener('abort', abort);
      if (error) reject(error);
      else resolve();
    });
  });
}

export function createLinkProbe(env: NodeJS.ProcessEnv = process.env, send: typeof fetch = fetch) {
  const inCluster = Boolean(env.KUBERNETES_SERVICE_HOST?.trim());
  const dispatcher = inCluster
    ? new ProxyAgent({uri:clusterProxy, connections:8})
    : new Agent({connect:{lookup:publicLookup}, connections:8});
  const request: typeof fetch = async (input, init) => {
    if (!(input instanceof URL) || !init?.signal) throw new Error('LINK_REQUEST_INVALID');
    if (inCluster) await checkDestination(input.hostname, init.signal);
    init.signal.throwIfAborted();
    const options = {...init, dispatcher};
    return send(input, options);
  };
  const probe: LinkProbe = (target, url, signal) => probeLink(target, url, signal, request);
  return {probe, transport:inCluster ? 'proxy' : 'direct', close:() => dispatcher.close()};
}
