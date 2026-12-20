import {expect,it} from 'vitest';
import {computeLayout} from '../src/graph/layout-core.js';

it('lays out 50k assets and 300k real edges with finite coordinates and exact adjacency',()=>{
  const count=50_000,ends=new Uint32Array(count*12);
  let e=0;
  for(let i=0;i<count;i++)for(let d=1;d<=6;d++){
    ends[e++]=i;ends[e++]=(i+d*197)%count;
  }
  const layout=computeLayout(count,ends);
  expect(layout.xy.length).toBe(count*2);
  expect(layout.xy.every(Number.isFinite)).toBe(true);
  expect(layout.offsets[count]).toBe(ends.length);
  expect(layout.links.length).toBe(ends.length);
},20000);

it('keeps isolated assets and high-degree hubs representable with 32-bit offsets',()=>{
  const count=50_000,ends=new Uint32Array((count-1)*2);
  for(let i=1;i<count;i++){ends[(i-1)*2]=0;ends[(i-1)*2+1]=i;}
  const hub=computeLayout(count,ends);
  expect(hub.offsets[1]).toBe(count-1);
  expect(hub.xy.every(Number.isFinite)).toBe(true);
  const isolated=computeLayout(count,new Uint32Array());
  expect(isolated.offsets[count]).toBe(0);
  expect(isolated.xy.every(Number.isFinite)).toBe(true);
},20000);

it('keeps seeded positions stable and places new assets next to their existing neighbors',()=>{
  const seed=new Float32Array([10,20,NaN,NaN,30,40]);
  const {xy}=computeLayout(3,new Uint32Array([0,1]),seed);
  expect([...xy.slice(0,2)]).toEqual([10,20]);
  expect([...xy.slice(4,6)]).toEqual([30,40]);
  expect(Math.hypot(xy[2]-10,xy[3]-20)).toBeLessThan(200);
});
