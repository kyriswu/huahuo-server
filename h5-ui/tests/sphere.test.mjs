import { expect, it, vi } from 'vitest';
import { bindGestures } from '../src/graph/gestures.js';
import { arcPath, compose, fromTo, identity, interpolate, lens, matrix, pathDistance,
  rotate, sphereLayout, surface, surfaceField, turn } from '../src/graph/sphere.js';

function near(actual, expected) {
  expect(actual).toHaveLength(expected.length);
  expected.forEach((x,i) => expect(actual[i]).toBeCloseTo(x,6));
}

it('preserves asset identities, layout coordinates and degrees when painting the sphere', () => {
  const topology = { ids:['A','B','C','D'], moves:new Map([[1,[100,2]]]) };
  const data = { xy:new Float32Array([1,1, 3,0, 0,2, -1,-1]), offsets:new Uint32Array([0,2,3,4,4]) };
  const original = data.xy.slice();
  const { stars } = sphereLayout(topology,data,2);
  expect(data.xy).toEqual(original);
  expect(stars.map(s => s.id)).toEqual([0,1,2,3]);
  expect(stars.map(s => s.degree)).toEqual([2,1,1,0]);
  expect(stars.filter(s => s.hub).map(s => s.id)).toEqual([0]);
  for (const {normal} of stars) expect(Math.hypot(...normal)).toBeCloseTo(1,7);
  expect(sphereLayout(topology,data,2).stars).toEqual(stars);
  const texels = surfaceField(stars,16);
  expect(texels).toHaveLength(2*16**3);
  expect(texels.some((n,i) => i%2 && n>0)).toBe(true);
  expect(surfaceField(stars,16)).toEqual(texels);
});

it('keeps a unit rotation after many drags and can face even the antipode', () => {
  let q = identity;
  for (let i=0; i<5000; i++) q = turn(q,.013,-.046);
  expect(Math.hypot(...q)).toBeCloseTo(1,9);
  const v = [0,1,0];
  const up = rotate(v,matrix(q));
  const next = compose(fromTo(up,[0,0,1]),q);
  near(rotate(v,matrix(interpolate(q,next,1))),[0,0,1]);
  near(rotate(v,matrix(fromTo(v,[0,-1,0]))),[0,-1,0]);
  near(interpolate(q,q.map(x => -x),.5),q);
});

it('inverts the projection at the limb and follows a moving pinch midpoint', () => {
  for (const [x,y] of [[0,0],[.6,.8],[-.5,.3],[.99999,0]]) {
    const [a,b,c] = surface(x,y);
    near([a*lens(c),b*lens(c)],[x,y]);
    const anchor = surface((x+.05)/2,y/2);
    near(rotate([a,b,c],matrix(fromTo([a,b,c],anchor))),anchor);
  }
  near(surface(0,2),[0,1,0]);
});

it('picks the visible arc instead of its straight chord and meets the actual endpoints', () => {
  const a = surface(-.65,0), b = surface(.7,0);
  const path = arcPath(a,b,200,.15,.95,.99);
  near(path.slice(0,2),[-.65*200*.95,0]);
  near(path.slice(-2),[.7*200*.99,0]);
  const i = Math.floor(path.length/4)*2;
  expect(pathDistance(path,path[i],path[i+1])).toBeLessThan(1e-6);
  expect(pathDistance(path,0,0)).toBeGreaterThan(15);
  expect(arcPath(a,a,180,0).every(Number.isFinite)).toBe(true);
});

function gestures() {
  const canvas = {
    setPointerCapture() {}, getBoundingClientRect:() => ({left:0,top:0}),
    addEventListener() {}, removeEventListener() {},
  };
  const view = {
    scale:1, hitNode:() => ({id:3}), dragThreshold:type => type === 'touch' ? 8 : 4,
    move:vi.fn(), tap:vi.fn(), pinch:vi.fn(),
  };
  const detach = bindGestures(canvas,view);
  function send(type, x, id=1, pointerType='touch') {
    canvas['on'+type]({type,button:0,pointerId:id,pointerType,clientX:x,clientY:10});
  }
  return { canvas, view, detach, send };
}

it('only selects on release and rotates from a node once the drag threshold is crossed', () => {
  const {canvas,view,send,detach} = gestures();
  send('pointerdown',10);
  send('pointermove',16);
  expect(view.move).not.toHaveBeenCalled();
  expect(view.tap).not.toHaveBeenCalled();
  send('pointerup',16);
  canvas.onclick();
  expect(view.tap).toHaveBeenCalledWith({id:3},null);
  send('pointerdown',10);
  send('pointermove',19);
  send('pointerup',19);
  canvas.onclick();
  expect(view.move).toHaveBeenCalledWith({id:3},9,0);
  expect(view.tap).toHaveBeenCalledTimes(1);
  detach();
  expect(canvas.onpointerdown).toBeNull();
});

it('ignores the residual finger after a pinch, including a cancelled pointer', () => {
  const {canvas,view,send,detach} = gestures();
  send('pointerdown',50);
  send('pointerdown',100,2);
  send('pointermove',150,2);
  expect(view.pinch).toHaveBeenCalledWith({x:75,y:10,gap:50},{x:100,y:10,gap:100},2);
  send('pointercancel',150,2);
  send('pointermove',70);
  send('pointerup',70);
  canvas.onclick();
  expect(view.move).not.toHaveBeenCalled();
  expect(view.tap).not.toHaveBeenCalled();
  detach();
});
