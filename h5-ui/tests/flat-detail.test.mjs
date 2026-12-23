import { expect, it, vi } from 'vitest';
import { alignedFlatEnds, detailOpacity, flatDetail } from '../src/graph/flat-detail.js';
import { prepareFlatLayout } from '../src/graph/flat-layout.js';

it('keeps one stable set of real points and reveals the 50,000 edges only after their endpoints', () => {
  const count = 10_000;
  let seed = 212;
  const random = () => (seed = (Math.imul(1664525,seed)+1013904223)>>>0) / 2**32;
  const xy = Float32Array.from({length:2*count}, () => random()*1000);
  const before = xy.slice();
  const ends = new Uint32Array(10*count);
  for (let i=0;i<count;i++) {
    for (let j=0;j<5;j++) {
      const index=i*10+2*j;
      ends[index]=i;
      ends[index+1]=(i+1+197*j)%count;
    }
  }
  const {pointStart,edgeStart,edgesForDraw,offsets}=flatDetail(xy,ends);
  const at = (starts,z) => starts.filter(t => detailOpacity(t,z)>0).length;
  expect([0,1,2,3].map(z=>at(pointStart,z))).toEqual([1200,3000,7200,10000]);
  expect([-1,0,1,2,3].map(z=>at(edgeStart,z))).toEqual([180,180,450,1400,50000]);
  expect(at(pointStart,-1)).toBe(1200);
  expect(pointStart.every(t=>detailOpacity(t,3)===1)).toBe(true);
  expect(edgeStart.every((t,i)=>t>=pointStart[ends[2*i]] && t>=pointStart[ends[2*i+1]])).toBe(true);
  expect(new Set(edgesForDraw).size).toBe(50_000);
  expect(edgesForDraw.every((e,i)=>!i || edgeStart[e]>=edgeStart[edgesForDraw[i-1]])).toBe(true);
  expect(offsets[count]).toBe(100_000);
  expect(xy.every((v,i)=>v===before[i])).toBe(true);
  expect(detailOpacity(.5,.58)).toBeCloseTo(.5);
});

it('aligns full pairs by asset and rejects a changed snapshot even with the same counts', () => {
  const topology = { owner:'A', ids:['a','b','c','d'], totalEdges:2,
    ends:Uint32Array.of(0,1),degrees:Uint32Array.of(1,1,1,1) };
  const full = { owner:'A', ids:['c','a','b','d'], ends:Uint32Array.of(0,3,1,2) };
  expect(alignedFlatEnds(topology, full)).toEqual(Uint32Array.of(2,3,0,1));
  expect(alignedFlatEnds(topology, {...full, owner:'B'})).toBeNull();
  expect(alignedFlatEnds(topology, {...full, ids:['c','a','b','x']})).toBeNull();
  expect(alignedFlatEnds(topology, {...full, ends:Uint32Array.of(0,1,2,3)})).toBeNull();
  expect(alignedFlatEnds(topology, {...full, ends:Uint32Array.of(1,2,1,2)})).toBeNull();
});

function partial() {
  const ids=Array.from({length:2001},(_,i)=>String(i));
  const degrees=new Uint32Array(ids.length);
  degrees.set([2,1,1]);
  const topology={ids,ends:Uint32Array.of(0,1),totalEdges:2,degrees};
  const layout={xy:new Float32Array(ids.length*2)};
  return {topology,layout};
}

it('keeps 3D immutable while completing a flat graph, with a sampled fallback on failure',async()=>{
  const {topology,layout}=partial();
  const full={ids:topology.ids,ends:Uint32Array.of(0,1,0,2)};
  const prepare=load=>new Promise(resolve=>prepareFlatLayout(topology,layout,resolve,load));
  const complete=await prepare(async()=>full);
  expect(complete.partial).toBe(false);
  expect(complete.detail.offsets[1]).toBe(2);
  expect(complete.ends).toEqual(full.ends);
  const incomplete=await prepare(async()=>{throw new Error('offline');});
  expect(incomplete.partial).toBe(true);
  expect(incomplete.detail.offsets[1]).toBe(1);
  expect(topology.ends).toEqual(Uint32Array.of(0,1));
});

it('aborts a pending full graph request on returning to 3D',async()=>{
  const {topology,layout}=partial();
  const ready=vi.fn();
  let signal,finish;
  const stop=prepareFlatLayout(topology,layout,ready,s=>{
    signal=s;
    return new Promise(resolve=>{finish=resolve;});
  });
  await Promise.resolve();
  stop();
  expect(signal.aborted).toBe(true);
  finish({ids:topology.ids,ends:Uint32Array.of(0,1,0,2)});
  await Promise.resolve();
  expect(ready).not.toHaveBeenCalled();
});

it.each(['AUTH_REQUIRED','AUTH_SESSION_REPLACED','FORBIDDEN','ASSET_GRAPH_DISABLED','changed owner'])(
  'does not show a cached graph after %s while filling in connections', async code => {
    const {topology,layout}=partial();
    const ready=vi.fn();
    const error=await new Promise(resolve=>prepareFlatLayout(topology,layout,ready,async()=>{
      if (code==='changed owner') return {owner:'another'};
      throw new Error(code);
    },resolve));
    expect(error.message).toBe(code==='changed owner' ? 'AUTH_REQUIRED' : code);
    expect(ready).not.toHaveBeenCalled();
  }
);

it('keeps a partial view without requesting a full response beyond the service limit',async()=>{
  const {topology,layout}=partial();
  topology.totalEdges=300_001;
  const request=vi.fn();
  const model=await new Promise(resolve=>prepareFlatLayout(topology,layout,resolve,request));
  expect(request).not.toHaveBeenCalled();
  expect(model.partial).toBe(true);
});
