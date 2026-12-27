import {expect,it} from 'vitest';
import {reuseGraphLayout,sameGraph} from '../../shared-ui/asset-graph/topology.js';
import {adjacency,computeLayout,linkStrength} from '../../shared-ui/asset-graph/layout-core.js';
import {baseRadius,createRegionIndex,detailLevels,firstLevel,includeNeighbors,regionEdges,visibility} from '../../shared-ui/asset-graph/regions.js';
import {layoutRecord,restorePositions} from '../../shared-ui/asset-graph/layout-cache.js';
import { createMockFixture, graphPage } from '../src/graph/mock-data.js';
import { buildGraph } from '../../shared-ui/asset-graph/model.js';
import { createOverviewLayout } from '../../shared-ui/asset-graph/layout.js';
import { overviewDisplay } from '../../shared-ui/asset-graph/overview-display.js';

it('密集全景按实际点群整理外缘，保留原始布局，并能从缓存坐标复现', () => {
  const small = new Float32Array([3, 4, 1, 9]);
  expect(overviewDisplay(small)).toBe(small);
  for (const count of [1000, 2000, 3000, 5000]) {
    const {xy} = computeLayout(count, new Uint32Array());
    // 模拟边缘参差、中心偏密的点群。
    for (let i = 0; i < xy.length; i += 2) {
      const factor = Math.hypot(xy[i], xy[i + 1]) / (49 * Math.sqrt(count));
      xy[i] *= factor;
      xy[i + 1] *= factor * .86;
    }
    const original = xy.slice();
    const display = overviewDisplay(xy);
    expect(display).toHaveLength(xy.length);
    expect(display.every(Number.isFinite)).toBe(true);
    expect(xy).toEqual(original);
    expect(overviewDisplay(original)).toEqual(display);
    const rim = new Float32Array(36);
    for (let i = 0; i < display.length; i += 2) {
      const x = display[i], y = display[i + 1];
      const sector = Math.floor((Math.atan2(y, x) + Math.PI) * 18 / Math.PI) % 36;
      rim[sector] = Math.max(rim[sector], Math.hypot(x, y));
    }
    expect(Math.min(...rim) / Math.max(...rim)).toBeGreaterThan(.89);
  }
});

it('背景微点与可选节点分开查询，放大后不重复显示或带回已隐藏的资产', () => {
  const xy = new Float32Array([1,1, 2,2, 3,3, 4,4, 5,5]);
  const index = createRegionIndex(xy, new Uint8Array([10,9,8,7,6]));
  const box = {left:0, right:8, top:0, bottom:8};
  const hidden = new Set([3]);
  expect(index.query(box,9,hidden)).toEqual([0,1]);
  expect(index.query(box,6,hidden,8)).toEqual([2,4]);
  expect(index.query(box,8,hidden)).toEqual([0,1,2]);
  expect(index.query(box,6,hidden,7)).toEqual([4]);
});

it('拖动后的显示坐标跨刷新保留，资产重排后仍对应同一份资产', () => {
  const xy = new Float32Array([0,0, 12,20, 32,18]);
  const levels = new Uint8Array([8,7,6]);
  const previous = {
    key:'old', owner:'a', ids:['x','y','z'], layout:{xy,levels},
    moves:new Map([[0,[8,9]], [2,[-2,6]]]),
  };
  const row = globalThis.structuredClone(layoutRecord(previous,xy,levels));
  expect(restorePositions(previous,row)).toEqual({xy,levels,moves:previous.moves});
  const current = {key:'new', owner:'a', ids:['w','z','y']};
  reuseGraphLayout(current,previous);
  expect(current.moves).toEqual(new Map([[1,[-2,6]]]));
  expect(restorePositions(current,row).moves).toEqual(current.moves);
  expect(restorePositions({...current,owner:'b'},row)).toBeNull();
  row.moves.set(2,[0,NaN]);
  expect(restorePositions(previous,row)).toBeNull();
});

it('密集概览的外缘围成一圈，载入保存的布局时保留原坐标', async () => {
  const page = await graphPage(createMockFixture('small'), new globalThis.URLSearchParams()).json();
  const graph = buildGraph(page.data);
  const { layout, snapshot } = createOverviewLayout(graph);
  const radius = Math.max(...layout.nodes.map(p => Math.hypot(p.x, p.y)));
  const rim = layout.nodes.filter(p => Math.hypot(p.x, p.y) > radius * .9);
  const sectors = rim.map(p => Math.floor((Math.atan2(p.y, p.x) + Math.PI) * 6 / Math.PI) % 12);
  expect(new Set(sectors).size).toBe(12);
  expect(layout.edges).toEqual(graph.edges);
  expect(createOverviewLayout(graph, snapshot).snapshot).toEqual(snapshot);
});

it('keeps seeded positions stable and places new assets next to their existing neighbors',()=>{
  const seed=new Float32Array([10,20,NaN,NaN,30,40]);
  const {xy}=computeLayout(3,new Uint32Array([0,1]),seed);
  expect([...xy.slice(0,2)]).toEqual([10,20]);
  expect([...xy.slice(4,6)]).toEqual([30,40]);
  expect(Math.hypot(xy[2]-10,xy[3]-20)).toBeLessThan(200);
});

it('reveals the most connected local asset first and restores isolated points on zoom',()=>{
  const xy=new Float32Array([1,1,2,2,3,3,4,4]);
  const {offsets}=adjacency(4,new Uint32Array([0,1,1,2]));
  const levels=detailLevels(xy,offsets);
  const index=createRegionIndex(xy,levels);
  const box={left:0,right:8,top:0,bottom:8};
  const query=(zoom,hidden=new Set())=>index.query(box,firstLevel(zoom),hidden);
  expect(query(.01)).toEqual([1]);
  expect(query(.2).sort()).toEqual([0,1,2,3]);
  expect(query(.2,new Set([1]))).not.toContain(1);
  index.move(1,500,0);
  expect(query(.2)).not.toContain(1);
  expect(index.query({...box,left:500,right:508},4,new Set())).toEqual([1]);
  expect(visibility(4,1/16)).toBe(0);
  expect(visibility(4,1.3/16)).toBeGreaterThan(0);
  expect(visibility(4,1.3/16)).toBeLessThan(1);
  expect(visibility(4,2/16)).toBe(1);
  expect(baseRadius(0)).toBeGreaterThan(0);
  expect(baseRadius(2)).toBeLessThan(baseRadius(12));
  expect(baseRadius(49999)).toBeLessThan(5.25);
});

it('keeps a direct neighbor in the overview without promoting a chain of assets',()=>{
  const ends=new Uint32Array([0,1,0,2,1,3]);
  const xy=new Float32Array([0,0,130,0,230,0,300,0,500,0]);
  const levels=new Uint8Array([12,5,5,5,5]);
  includeNeighbors({xy,levels,...adjacency(5,ends)},ends,new Uint8Array([2,1,2]));
  expect([...levels]).toEqual([12,12,5,5,5]);
});

it('packs a mostly isolated overview into a disk instead of a rectangle',()=>{
  const {xy}=computeLayout(73,new Uint32Array([0,1,0,2,3,4,5,6]));
  const xs=xy.filter((_,i)=>i%2===0),ys=xy.filter((_,i)=>i%2===1);
  const width=Math.max(...xs)-Math.min(...xs),height=Math.max(...ys)-Math.min(...ys);
  expect(width/height).toBeGreaterThan(.9);
  expect(width/height).toBeLessThan(1.1);
  const radius=Math.max(width,height)/2;
  let maxDistance=0;
  for(let i=0;i<xy.length;i+=2)maxDistance=Math.max(maxDistance,Math.hypot(xy[i],xy[i+1]));
  expect(maxDistance).toBeLessThan(radius*1.12);
});


it('reuses a verified layout, keeping only overlapping coordinates after a change',()=>{
  const previous={key:'old',ids:['a','b'],layout:{xy:new Float32Array([10,20,30,40])}};
  const same={key:'old',ids:['a','b']};
  reuseGraphLayout(same,previous);
  expect(same.layout).toBe(previous.layout);
  const changed={key:'new',ids:['b','c']};
  reuseGraphLayout(changed,previous);
  expect(changed.layout).toBeUndefined();
  expect([...changed.seed]).toEqual([30,40,NaN,NaN]);
  const unrelated={ids:['c']};
  reuseGraphLayout(unrelated,previous);
  expect(unrelated.seed).toBeUndefined();
});

it('reuses only positions for surviving assets after a new login, deletion and insertion',()=>{
  const old={owner:'account-a',key:'before',ids:['a','b','c']};
  const xy=new Float32Array([20,30,40,50,60,70]),levels=new Uint8Array([5,6,7]);
  const row=globalThis.structuredClone(layoutRecord(old,xy,levels));
  expect(restorePositions(old,row)).toEqual({xy,levels});
  const current={...old,key:'after',ids:['b','c','new']};
  const partial=restorePositions(current,row);
  expect([...partial.xy]).toEqual([40,50,60,70,NaN,NaN]);
  expect(partial.levels).toBeUndefined();
  const actual=computeLayout(3,new Uint32Array([1,2]),partial.xy);
  expect([...actual.xy.slice(0,4)]).toEqual([40,50,60,70]);
  expect(actual.xy.every(Number.isFinite)).toBe(true);
  expect([...actual.offsets]).toEqual([0,0,1,2]);
  expect(restorePositions({...old,owner:'account-b'},row)).toBeNull();
  expect(restorePositions({...current,owner:null},row)).toBeNull();
  expect(restorePositions({...current,ids:['d','e','f']},row)).toBeNull();
  expect(restorePositions(current,{...row,version:0})).toBeNull();
  row.xy[0]=Infinity;
  expect(restorePositions(old,row)).toBeNull();
});

it('inserts three assets into a graph of 15k without a full simulation or moving older assets',()=>{
  const count=15_003,seed=new Float32Array(count*2).fill(NaN);
  for(let i=0;i<30000;i++)seed[i]=i;
  const ends=new Uint32Array([0,15000,0,15001,0,15002]);
  const {xy}=computeLayout(count,ends,seed,()=>{throw Error('unexpected full simulation')});
  expect(xy.subarray(0,30000).every((x,i)=>x===i)).toBe(true);
  expect(xy.every(Number.isFinite)).toBe(true);
  expect(new Set(xy.slice(-6)).size).toBe(6);
  expect(linkStrength(1)).toBeLessThan(linkStrength(2));
  expect(linkStrength(2)).toBe(linkStrength(3));
});

it('gives small and sparse views all direct links, bringing back deep links up close',()=>{
  const topology={ends:new Uint32Array([0,1,0,2,2,3]),priorities:new Uint8Array([2,1,3])};
  const layout={...adjacency(4,topology.ends),levels:new Uint8Array(4).fill(12),xy:new Float32Array(8)};
  const visible=(level,selected=null,ids=[0,1,2,3])=>regionEdges(ids,topology,layout,level,200000,selected);
  expect(visible(10)).toEqual([0,2]);
  expect(visible(6)).toEqual([0,2,1]);
  expect(visible(10,0)).toContain(1);
  expect(visible(6,null,[1,2,3])).toEqual([2]);
  expect(visible(10,null,[1])).toEqual([]);
});

it('reserves selected links while bounding dense hubs and varying the budget with viewport size',()=>{
  const ids=Array.from({length:601},(_,i)=>i);
  const ends=Uint32Array.from(ids.slice(1).flatMap(i=>[0,i,i,i%600+1]));
  const priorities=Uint8Array.from({length:1200},(_,i)=>i%8===0?1:2);
  const layout={...adjacency(ids.length,ends),levels:new Uint8Array(ids.length).fill(11),xy:new Float32Array(ids.length*2)};
  const sample=(level,area,selected=null)=>regionEdges(ids,{ends,priorities},layout,level,area,selected);
  const far=sample(10,216000);
  expect(far.length).toBeLessThanOrEqual(100);
  expect(far.length).toBeLessThan(sample(10,432000).length);
  expect(far.length).toBeLessThan(sample(7,216000).length);
  expect(sample(6,216000).length).toBeLessThan(sample(7,216000).length);
  expect(new Set(far).size).toBe(far.length);
  expect(far.every(e=>priorities[e]!==1)).toBe(true);
  expect(far.filter(e=>ends[2*e]===0).length).toBeLessThanOrEqual(2);
  const focused=sample(10,216000,0).filter(e=>ends[2*e]===0);
  expect(focused.length).toBe(20);
  expect(focused.filter(e=>priorities[e]===1)).toHaveLength(2);
});

it('只有同账号、同结构的图才能跳过刷新布局，无摘要时核对节点、边和完整度数',()=>{
  const graph={owner:'a',ids:['a','b'],ends:new Uint32Array([0,1]),priorities:[1],degrees:[1,1],totalEdges:1};
  expect(sameGraph(graph,{...graph,ids:['a','b'],ends:new Uint32Array([0,1])})).toBe(true);
  for (const change of [{owner:'b'},{ids:['b','a']},{priorities:[3]},{ends:[1,0]},{degrees:[1,2]},{totalEdges:2}]) {
    expect(sameGraph(graph,{...graph,...change})).toBe(false);
  }
});
