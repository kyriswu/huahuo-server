import { afterEach, describe, expect, it, vi } from 'vitest';
import { endpointId, justOneSearch } from '../../src/integrations/data-providers/catalog.js';
import { ProviderHealth } from '../../src/integrations/data-providers/health.js';
import { ProviderClient } from '../../src/integrations/data-providers/request.js';
import { collectionRequest } from '../../src/integrations/collection/http.js';
import { EndpointCircuit } from '../../src/modules/external-world/endpoint-circuit.js';
import type { Dependencies } from '../../src/plugins/dependencies.js';

const id=endpointId({provider:'justone',method:'GET',path:justOneSearch.douyin});
const other=endpointId({provider:'justone',method:'GET',path:justOneSearch.xiaohongshu});
const minute=60_000;
const admitted={finish:expect.any(Function)};
afterEach(()=>{vi.restoreAllMocks();});

function fixture() {
  const data=new Map<string,string>();
  const compareAndSet=vi.fn(async (_script:string,_n:number,key:string,expected:string,next:string)=>{
    if ((data.get(key)??'')!==expected) return 0;
    data.set(key,next);
    return 1;
  });
  const get=vi.fn(async (key:string)=>data.get(key)??null);
  const cache={get,eval:compareAndSet} as unknown as NonNullable<Dependencies['cache']>;
  const health=new ProviderHealth('test',cache);
  const worker=()=>new EndpointCircuit('test',cache,health);
  const gate=worker();
  const clock=vi.spyOn(Date,'now').mockReturnValue(1_800_000_000_000);
  const advance=(ms:number)=>clock.mockReturnValue(Date.now()+ms);
  const fail=async()=>{
    for (const sample of ['a','b','c']) await health.reportResult({id,sample,outcome:'FAILURE',at:Date.now()});
  };
  const permit=async()=>{
    const p=await gate.acquire(id);
    if ('waitMs' in p) throw Error('Unexpected delay: '+p.waitMs);
    return p;
  };
  const compete=async(count=12)=>{
    const results=await Promise.all(Array.from({length:count},()=>worker().acquire(id)));
    const probes=results.filter(p=>'finish' in p);
    expect(probes).toHaveLength(1);
    expect(results.filter(p=>'waitMs' in p)).toEqual(Array(count-1).fill({waitMs:minute}));
    return probes[0]!;
  };
  return {health,cache,gate,advance,fail,permit,compete,compareAndSet,get};
}

describe('collection circuit per physical endpoint',()=>{
  it('blocks only the expired JustOneAPI endpoint after 300 and reopens after one successful probe',async()=>{
    const {health,cache,gate,advance,compete}=fixture();
    const fetchImpl=vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({code:300}))
      .mockResolvedValueOnce(Response.json({code:0,data:{items:[]}}));
    const request=collectionRequest(new ProviderClient('justone','fixture',fetchImpl,health));
    const signal=new AbortController().signal;
    const search=(keyword:string)=>request(justOneSearch.douyin,{keyword},{signal,
      acquireEndpoint:key=>new EndpointCircuit('test',cache,health).acquire(key)});
    await expect(search('a')).rejects.toMatchObject({code:'WORLD_PROVIDER_ENDPOINT_UNAVAILABLE'});
    await expect(health.getStatus(id)).resolves.toBe('ABNORMAL');
    await expect(search('b')).rejects.toMatchObject({code:'WORLD_ENDPOINT_DEFERRED',retryAfterMs:5*minute});
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(await gate.acquire(other)).toEqual(admitted);
    advance(5*minute);
    const probe=await compete();
    await request(justOneSearch.douyin,{keyword:'c'},{signal,acquireEndpoint:async()=>probe});
    await expect(health.getStatus(id)).resolves.toBe('NORMAL');
    expect(await gate.acquire(id)).toEqual(admitted);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('does not reserve healthy, unknown or merely degraded endpoints or count failures a second time',async()=>{
    const {health,gate,permit,compareAndSet}=fixture();
    for (let i=0;i<4;i++) await (await permit()).finish('FAILURE');
    expect(compareAndSet).not.toHaveBeenCalled();
    for (const level of ['HEALTHY','DEGRADED','UNHEALTHY_PARTIAL','ERROR'] as const) {
      await health.publish(id,{at:Date.now(),level});
      expect(await gate.acquire(id)).toEqual(admitted);
    }
  });

  it('times the initial hold from the passive incident and isolates endpoints and environments',async()=>{
    const {health,gate,advance,fail,cache}=fixture();
    await fail();
    advance(minute);
    expect(await gate.acquire(id)).toEqual({waitMs:4*minute});
    expect(await gate.acquire(other)).toEqual(admitted);
    const independent=new EndpointCircuit('other',cache,new ProviderHealth('other',cache));
    expect(await independent.acquire(id)).toEqual(admitted);
    advance(4*minute-1);
    expect(await gate.acquire(id)).toEqual({waitMs:1});
    advance(1);
    expect(await health.getStatus(id)).toBe('UNKNOWN');
    expect(await gate.acquire(id)).toEqual(admitted);
  });

  it('coordinates the first call exactly at passive expiry and ignores a late health write after recovery',async()=>{
    const {gate,health,advance,fail,compete}=fixture();
    await fail();
    advance(5*minute);
    const probe=await compete();
    await probe.finish('SUCCESS');
    await probe.finish('FAILURE');
    expect(await gate.acquire(id)).toEqual(admitted);
    expect(await gate.acquire(id)).toEqual(admitted);
    await health.reportResult({id,at:Date.now(),outcome:'SUCCESS',sample:'ok'});
    advance(1);
    await fail();
    expect(await gate.acquire(id)).toEqual({waitMs:5*minute});
  });

  it('backs failed probes off for 10, 20 then at most 30 minutes, even if health has aged out',async()=>{
    const {gate,advance,fail,compete}=fixture();
    await fail();
    expect(await gate.acquire(id)).toEqual({waitMs:5*minute});
    advance(5*minute);
    for (const delay of [10,20,30,30]) {
      const probe=await compete();
      await probe.finish(delay===20?'UNAVAILABLE':'FAILURE');
      expect(await gate.acquire(id)).toEqual({waitMs:delay*minute});
      advance(delay*minute);
    }
    await (await compete()).finish('SUCCESS');
    expect(await gate.acquire(id)).toEqual(admitted);
  });

  it('does not let repeated negative polls postpone the probe or a lagging report reopen it',async()=>{
    const {gate,health,advance,compete}=fixture();
    for (let i=0;i<5;i++) {
      await health.publish(id,{level:'UNHEALTHY_ZERO',at:Date.now()});
      expect(await gate.acquire(id)).toEqual({waitMs:(5-i)*minute});
      advance(minute);
    }
    await (await compete()).finish('SUCCESS');
    expect(await health.getStatus(id)).toBe('ABNORMAL');
    expect(await gate.acquire(id)).toEqual(admitted);
  });

  it('does not probe a paused endpoint and exposes a stale level only as historical evidence',async()=>{
    const {gate,health,advance,fail,compete}=fixture();
    await fail();
    await gate.acquire(id);
    advance(5*minute);
    const at=Date.now();
    await health.publish(id,{level:'PAUSED',at});
    expect(await gate.acquire(id)).toEqual({waitMs:minute});
    advance(3*minute);
    expect(await gate.acquire(id)).toEqual({waitMs:minute});
    advance(1);
    expect((await health.snapshots([id])).get(id)).toMatchObject({
      level:'STALE',officialLevel:'PAUSED',checked:at,health:'UNKNOWN',
    });
    await (await compete()).finish('SUCCESS');
    expect(await gate.acquire(id)).toEqual(admitted);
  });

  it('does not keep blocking based solely on a stale report',async()=>{
    const {gate,health,advance,compete}=fixture();
    await health.publish(id,{level:'UNHEALTHY_ZERO',at:Date.now()});
    expect(await gate.acquire(id)).toEqual({waitMs:5*minute});
    advance(3*minute+1);
    await (await compete()).finish('SUCCESS');
    expect(await gate.acquire(id)).toEqual(admitted);
  });

  it('replaces a crashed probe without letting the old owner release its successor',async()=>{
    const {advance,fail,compete,gate}=fixture();
    await fail();
    advance(5*minute);
    const lost=await compete();
    advance(minute);
    const live=await compete();
    await lost.finish('SUCCESS');
    expect(await gate.acquire(id)).toEqual({waitMs:minute});
    await live.finish('FAILURE');
    expect(await gate.acquire(id)).toEqual({waitMs:10*minute});
  });

  it('does not treat cancellation or an ignored probe as success or another technical failure',async()=>{
    const {advance,permit,compete,gate}=fixture();
    await (await permit()).finish('UNAVAILABLE');
    expect(await gate.acquire(id)).toEqual({waitMs:5*minute});
    advance(5*minute);
    await (await compete()).finish('IGNORE');
    expect(await gate.acquire(id)).toEqual({waitMs:5000});
    advance(5000);
    await (await compete()).finish('FAILURE');
    expect(await gate.acquire(id)).toEqual({waitMs:10*minute});
  });

  it('keeps the longest concurrent account cooldown and respects a new retry-after during a probe',async()=>{
    const {advance,permit,compete,gate,health}=fixture();
    const calls=await Promise.all([permit(),permit(),permit()]);
    await Promise.all(calls.map((p,i)=>p.finish('IGNORE',[minute,60*minute,2*minute][i])));
    await health.reportResult({id,at:Date.now(),outcome:'SUCCESS',sample:'other-module'});
    expect(await health.getStatus(id)).toBe('NORMAL');
    expect(await gate.acquire(id)).toEqual({waitMs:60*minute});
    advance(60*minute);
    await (await compete()).finish('IGNORE',30_000);
    expect(await gate.acquire(id)).toEqual({waitMs:30_000});
    advance(30_000);
    await (await compete()).finish('SUCCESS');
    expect(await gate.acquire(id)).toEqual(admitted);
  });

  it('keeps a live probe fenced if an earlier ordinary request belatedly reports a short throttle',async()=>{
    const {advance,permit,compete,gate}=fixture();
    const early=await permit();
    await (await permit()).finish('IGNORE',1000);
    advance(1000);
    const live=await compete();
    advance(1000);
    await early.finish('IGNORE',1000);
    await live.finish('SUCCESS');
    expect(await gate.acquire(id)).toEqual({waitMs:minute-1000});
    advance(minute-1000);
    await compete();
  });

  it('allows ordinary calls on a cache miss and does not release an unreserved probe on CAS failure',async()=>{
    const {gate,get,health,advance,fail,compareAndSet}=fixture();
    get.mockRejectedValue(new Error('offline'));
    expect(await gate.acquire(id)).toEqual(admitted);
    get.mockRestore();
    const unavailable=new EndpointCircuit('test',undefined,health);
    expect(await unavailable.acquire(id)).toEqual(admitted);
    await fail();
    expect(await unavailable.acquire(id)).toEqual({waitMs:minute});
    advance(5*minute);
    compareAndSet.mockRejectedValue(new Error('offline'));
    expect(await gate.acquire(id)).toEqual({waitMs:minute});
    compareAndSet.mockResolvedValue(0);
    expect(await gate.acquire(id)).toEqual({waitMs:1000});
  });
});
