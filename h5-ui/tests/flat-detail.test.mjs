import { expect, it, vi } from 'vitest';
import { alignedFlatEnds, detailOpacity, flatDetail } from '../../shared-ui/asset-graph/flat-detail.js';
import { completeFlatLayout, prepareFlatLayout } from '../../shared-ui/asset-graph/flat-layout.js';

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

function partial(count = 2001) {
  const ids=Array.from({length:count},(_,i)=>String(i));
  const degrees=new Uint32Array(ids.length);
  degrees.set([2,1,1]);
  const topology={ids,ends:Uint32Array.of(0,1),totalEdges:2,degrees};
  const layout={xy:new Float32Array(ids.length*2)};
  return {topology,layout};
}

async function prepare(topology,layout) {
  return new Promise(resolve=>prepareFlatLayout(topology,layout,resolve));
}

it.each([100,2001])('presents all %i points before loading the remaining relations',async count=>{
  const {topology,layout}=partial(count);
  const full={ids:topology.ids,ends:Uint32Array.of(0,1,0,2)};
  const model=await prepare(topology,layout);
  expect(model.nodes).toHaveLength(count);
  expect(model.partial).toBe(true);
  expect(model.nodes[0].degree).toBe(2);
  expect(model.detail.offsets[1]).toBe(1);
  const before=globalThis.structuredClone(model.nodes);
  const complete=await new Promise(resolve=>completeFlatLayout(topology,model,resolve,async()=>full));
  expect(complete.detail.offsets[1]).toBe(2);
  expect(complete.ends).toEqual(full.ends);
  expect(complete.layers.flatMap(layer=>layer.edges)).toEqual([{a:0,b:2}]);
  expect(complete.added).toEqual(Uint8Array.of(0,1));
  expect(model.nodes).toEqual(before);
  expect(model.ends).toBe(topology.ends);
  expect(topology.ends).toEqual(Uint32Array.of(0,1));
});

it('keeps the existing model on network failure or a different snapshot',async()=>{
  const {topology,layout}=partial();
  const model=await prepare(topology,layout);
  const complete=load=>new Promise(resolve=>completeFlatLayout(topology,model,resolve,load));
  expect(await complete(async()=>{throw new Error('offline');})).toBeNull();
  expect(await complete(async()=>({ids:topology.ids,ends:Uint32Array.of(1,2,0,2)}))).toBeNull();
  expect(model.partial).toBe(true);
  expect(model.detail.offsets[1]).toBe(1);
});

it('aborts a pending full graph request on returning to 3D',async()=>{
  const {topology,layout}=partial();
  const model=await prepare(topology,layout);
  const ready=vi.fn();
  let signal,finish;
  const stop=completeFlatLayout(topology,model,ready,s=>{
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
    const model=await prepare(topology,layout);
    const ready=vi.fn();
    const error=await new Promise(resolve=>completeFlatLayout(topology,model,ready,async()=>{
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
  const model=await prepare(topology,layout);
  expect(completeFlatLayout(topology,model,vi.fn(),request)).toBeNull();
  expect(request).not.toHaveBeenCalled();
  expect(model.partial).toBe(true);
});
