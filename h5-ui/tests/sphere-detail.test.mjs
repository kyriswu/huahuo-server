import { expect, it } from 'vitest';
import { overviewArcs, endpointWeight, focusGradient, localTitles, titleLimit, selectionGuide } from '../../shared-ui/asset-graph/sphere-detail.js';

function point(id, x, y, degree = 3, z = 1) {
  return { id, x, y, degree, view:[0,0,z] };
}

const field = [
  point(0,195,250,20), point(1,195,249), point(2,66,180), point(3,316,230),
  point(4,208,400), point(5,268,70), point(6,303,375), point(7,72,60),
  point(8,180,40,50,-1), point(9,125,300,90), point(10,185,550),
];
const opacity = id => id === 9 ? 0 : 1;

it('keeps a central title, separates labels and uses only real front-facing assets', () => {
  const ids = localTitles(field,390,500,[],opacity);
  expect(ids).toHaveLength(5);
  expect(ids[0]).toBe(0);
  expect(ids.every(i => ![1,8,9,10].includes(i))).toBe(true);
  expect(new Set(ids).size).toBe(ids.length);
  expect(localTitles(field,390,500,[],opacity)).toEqual(ids);
  expect(localTitles(field,280,500,[],opacity).length).toBeLessThanOrEqual(3);
  expect(localTitles(field.slice(0,2),390,500,[],opacity)).toEqual([0]);
});

it('favours the previous title after a small movement and keeps only the main title at every focus scale', () => {
  const close = [point(1,193,246),point(2,187,240)];
  expect(localTitles(close,390,500,[2],opacity)).toEqual([2]);
  for (const scale of [.6,1,2.64,8,12]) {
    expect(localTitles(field,320,360,[2,3],opacity,0,scale)).toEqual([0]);
    expect(localTitles([],320,360,[],opacity,9,scale)).toEqual([9]);
  }
});

it('indicates the exit direction at the usable viewport edge and also handles the back hemisphere', () => {
  function guide(x,y,z=1) { return selectionGuide(point(0,x,y,0,z),390,430,220); }
  expect(guide(195,220)).toBeNull();
  expect(guide(540,220)).toMatchObject({x:378,angle:0});
  expect(guide(-80,220).x).toBeCloseTo(12);
  expect(guide(195,480).y).toBeCloseTo(418);
  expect(guide(195,0).y).toBeCloseTo(12);
  expect(guide(195,220,-1).y).toBeCloseTo(12);
  expect(guide(160,220,-.4).x).toBeCloseTo(12);
});

it('draws one continuous stroke with softer middles on long arcs and no bright off-screen end', () => {
  function alpha(span,weight,forward=true) {
    const values = [];
    const ctx = { createLinearGradient(x,y,x1,y1) {
      expect([x,y,x1,y1]).toEqual([0,0,span,0]);
      return {addColorStop(t,color) {
        expect(t).toBeGreaterThanOrEqual(0);
        expect(t).toBeLessThanOrEqual(1);
        if (color.startsWith('rgba')) values.push(Number(color.split(',').at(-1).slice(0,-1)));
      }};
    }};
    focusGradient(ctx,forward ? [0,0,span,0] : [span,0,0,0],forward,.4,weight,1);
    expect(values.every(v => v > 0 && v <= 1)).toBe(true);
    return values;
  }
  const long = alpha(180,1);
  expect(alpha(180,1,false)).toEqual(long);
  expect(Math.min(...long)).toBeLessThan(Math.min(...alpha(40,1)));
  expect(long[0]).toBeGreaterThan(.9);
  expect(long.at(-1)).toBeGreaterThan(.9);
  expect(alpha(450,0).at(-1)).toBeLessThan(.15);
  expect(endpointWeight(point(1,130,100),390,440)).toBe(1);
  expect(endpointWeight(point(1,430,100),390,440)).toBe(0);
  alpha(0,1);
});

it('从全景两个标题平滑增加到八个，最新资产可见时优先，保持仍有空间的旧标题',()=>{
  expect([.6,1,1.5,2.3,3,4.6,6,8,12].map(z=>titleLimit(z,390,510))).toEqual([0,2,3,4,5,6,7,8,8]);
  expect(titleLimit(12,320,400)).toBe(6);
  const first=localTitles(field,390,500,[],opacity,null,1,5);
  expect(first).toHaveLength(2);
  expect(first[0]).toBe(5);
  const shifted=field.map(p=>({...p,x:p.x+2,y:p.y-2}));
  expect(localTitles(shifted,390,500,first,opacity,null,1.03,5)).toEqual(first);
  expect(localTitles(field,390,500,[],opacity,null,.6,5)).toEqual([]);
  expect(localTitles(field,390,500,[],opacity,null,1,8)).not.toContain(8);
});

function star(id,px,py,hub=false) {
  return {...point(id,195+160*px,300+160*py),px,py,hub,grain:.5};
}

it('prefers a visible bright endpoint and does not invent an overview connection', () => {
  const stars = [star(0,0,0), star(1,0,.24), star(2,.32,0,true), star(3,-.23,0)];
  const topology = {ends:[0,1, 0,2, 0,3],priorities:[1,1,1]};
  const choose = edges => overviewArcs(edges,stars,topology,()=>1,null,390,600);
  expect(choose([0,1,2])).toEqual([1,0]);
  expect(choose([])).toEqual([]);
  stars[2].view[2] = -.2;
  expect(choose([0,1])).toEqual([0]);
  stars[1].x = 392;
  expect(choose([0,1])).toEqual([]);
});

it('uses the D arc budget for separated links and caps it on dense globes', () => {
  const stars = [], ends = [], priorities = [];
  for (const y of [-.72,-.43,-.14,.14,.43,.72]) for (const x of [-.6,-.3,0,.3,.6]) {
    const i = stars.length;
    stars.push(star(i,x-.1,y),star(i+1,x+.1,y));
    ends.push(i,i+1);
    priorities.push(1);
  }
  while (stars.length<3000) stars.push(star(stars.length,0,0));
  const edges = priorities.map((_,i)=>i);
  const choose = count => overviewArcs(edges,stars.slice(0,count),{ends,priorities},()=>1,23,390,600);
  expect(choose(300)).toHaveLength(11);
  expect(choose(500)).toHaveLength(14);
  const lines = choose(3000);
  expect(lines).toHaveLength(22);
  expect(lines[0]).toBe(11);
  expect(new Set(lines.flatMap(e=>ends.slice(2*e,2*e+2))).size).toBe(44);
});

it('includes nearby arcs and limits long arcs to small overviews', () => {
  const stars = [star(0,0,0), star(1,.49,0), star(2,0,.42), star(3,-.59,0)];
  while (stars.length<100) stars.push(star(stars.length,0,0));
  const topology = {ends:[0,1, 0,2, 0,3],priorities:[1,1,1]};
  const choose = edges => overviewArcs(edges,stars,topology,()=>1,null,390,600);
  expect(choose([0,1,2])).toEqual([1,0]);
  expect(choose([2])).toEqual([2]);
  while (stars.length<300) stars.push(star(stars.length,0,0));
  expect(choose([2])).toEqual([]);
  stars[1].px = .22;
  expect(choose([0,1,2])).toEqual([0,1]);
});
