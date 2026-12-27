import {setImmediate} from 'node:timers/promises';
import {afterEach,expect,it} from 'vitest';
import {computeLayout} from '../../shared-ui/asset-graph/layout-core.js';
import {detailLevels,detailZoom,includeNeighbors,visibility} from '../../shared-ui/asset-graph/regions.js';

// 两项同步布局在 CI 上合计可能超过 Vitest 的 60 秒 RPC 时限。
// 跨过一次完整的 I/O 轮询，让测试进程在下一次布局前接收上报回执。
afterEach(async () => {
  await setImmediate();
  await setImmediate();
});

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
  layout.levels=detailLevels(layout.xy,layout.offsets);
  includeNeighbors(layout,ends,new Uint8Array(ends.length/2).fill(2));
  const zoom=detailZoom(count,1512,594,.03);
  const visible=layout.levels.map(level=>Number(visibility(level,zoom)>.45));
  let lines=0;
  for(let i=0;i<ends.length;i+=2)if(visible[ends[i]]&&visible[ends[i+1]])lines++;
  expect(lines).toBeGreaterThan(100);
  expect(visible.reduce((a,b)=>a+b,0)).toBeLessThan(3000);
},60000);

it('keeps isolated assets and high-degree hubs representable with 32-bit offsets',()=>{
  const count=50_000,ends=new Uint32Array((count-1)*2);
  for(let i=1;i<count;i++){ends[(i-1)*2]=0;ends[(i-1)*2+1]=i;}
  const hub=computeLayout(count,ends);
  expect(hub.offsets[1]).toBe(count-1);
  // A single hub flying outside the layout would shrink the rest of the overview to a pixel.
  expect(hub.xy.every(v=>Math.abs(v)<2*49*Math.sqrt(count))).toBe(true);
  const isolated=computeLayout(count,new Uint32Array());
  expect(isolated.offsets[count]).toBe(0);
  expect(isolated.xy.every(Number.isFinite)).toBe(true);
},60000);
