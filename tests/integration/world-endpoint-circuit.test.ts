import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import { expect, it, vi } from 'vitest';
import { endpointId, justOneSearch } from '../../src/integrations/data-providers/catalog.js';
import { ProviderHealth } from '../../src/integrations/data-providers/health.js';
import { EndpointCircuit } from '../../src/modules/external-world/endpoint-circuit.js';

it('grants one collection probe lease across Redis clients, even after a worker dies',async()=>{
  const url=new URL(process.env.REDIS_CACHE_URL??'');
  if (process.env.APP_ENV!=='test' || url.hostname!=='127.0.0.1' || !url.port || url.pathname!=='/14') {
    throw new Error('ISOLATED_REDIS_REQUIRED');
  }
  const prefix='test:world-circuit:'+randomUUID();
  const clients=Array.from({length:8},()=>new Redis(url.href,{lazyConnect:true,maxRetriesPerRequest:0}));
  const cache=clients[0]!;
  const id=endpointId({provider:'justone',method:'GET',path:justOneSearch.douyin});
  const health=new ProviderHealth(prefix,cache);
  const workers=clients.map(c=>new EndpointCircuit(prefix,c,new ProviderHealth(prefix,c)));
  const compete=async()=>{
    const attempts=await Promise.all(workers.map(worker=>worker.acquire(id)));
    const probes=attempts.filter(p=>'finish' in p);
    expect(probes).toHaveLength(1);
    return probes[0]!;
  };
  const at=Date.now();
  const time=vi.spyOn(Date,'now').mockReturnValue(at);
  try {
    await Promise.all(clients.map(c=>c.connect()));
    for (const sample of ['first','second','third']) await health.reportResult({id,sample,at,outcome:'FAILURE'});
    expect(await workers[0]!.acquire(id)).toEqual({waitMs:300_000});
    time.mockReturnValue(at+300_000);
    const lost=await compete();
    time.mockReturnValue(at+360_000);
    const active=await compete();
    await lost.finish('SUCCESS');
    expect(await workers[3]!.acquire(id)).toEqual({waitMs:60_000});
    await active.finish('FAILURE');
    expect(await workers[4]!.acquire(id)).toEqual({waitMs:600_000});
    time.mockReturnValue(at+960_000);
    await (await compete()).finish('SUCCESS');
    const resumed=await Promise.all(workers.map(worker=>worker.acquire(id)));
    expect(resumed.every(p=>'finish' in p)).toBe(true);
  } finally {
    time.mockRestore();
    try {
      if (cache.status==='ready') await cache.del(prefix+':provider-health:'+id,prefix+':world:endpoint-circuit:'+id);
    } finally { for (const client of clients) client.disconnect(); }
  }
});
