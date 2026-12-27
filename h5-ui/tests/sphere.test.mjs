import { expect, it, vi } from 'vitest';
import { bindGestures } from '../../shared-ui/asset-graph/gestures.js';
import { arcPath, compose, crowding, fromTo, identity, interpolate, lens, matrix, overviewOrientation, pathDistance,
  rotate, sphereLayout, sphereStyle, surface, surfaceField, turn } from '../../shared-ui/asset-graph/sphere.js';
import { chronologicalNodes } from '../../shared-ui/asset-graph/model.js';
import { createLargeCanvas, prepareLayout, smallTopology } from '../../shared-ui/asset-graph/large-canvas.js';
import { createCanvasSky } from '../../shared-ui/asset-graph/sphere-canvas.js';

it('uses the same projected point coordinates and depth without WebGL, independent of asset count', () => {
  const painted = [];
  const ctx = {
    canvas:{ownerDocument:{createElement:()=>({getContext:()=>ctx})}},
    createImageData:(w,h)=>({data:new Uint8ClampedArray(w*h*4)}),
    createRadialGradient:()=>({addColorStop:vi.fn()}),
    save:vi.fn(),restore:vi.fn(),translate:vi.fn(),scale:vi.fn(),beginPath:vi.fn(),
    arc:vi.fn(),clip:vi.fn(),fillRect:vi.fn(),putImageData:vi.fn(),
    drawImage(image,x,y,w,h) {
      if (w===h && image.width===32) painted.push([x+w/2,y+h/2,this.globalAlpha]);
    },
  };
  const sky = createCanvasSky(ctx);
  const points = new Float32Array([.5,-.25,.8,.6,.5,1,0,.8, -.5,.25,-.8,.6,.5,1,0,.8]);
  for (const count of [8,10000]) {
    painted.length=0;
    sky.draw(points,2,{width:400,centerY:255,radius:160,style:sphereStyle(count),
      height:510,focus:0,rotation:matrix(identity),dense:crowding(count,1),zoom:1});
    expect(painted).toHaveLength(2);
    near(painted[0].slice(0,2),[280,215]);
    near(painted[1].slice(0,2),[120,295]);
    expect(painted[0][2]).toBeGreaterThan(painted[1][2]);
  }
});

it('keeps the first full layout for this visit even when the worker finishes later', async () => {
  const topology = {ids:['a','b'],ends:new Uint32Array([0,1]),priorities:new Uint8Array([2])};
  const worker = { postMessage:vi.fn(), terminate:vi.fn() };
  vi.stubGlobal('Worker',class { constructor() { return worker; } });
  const show = vi.fn(), fallback = vi.fn();
  const cancel = prepareLayout(topology,show,fallback,{stable:true});
  try {
    await Promise.resolve();
    const preview = { initial:true, xy:new Float32Array([0,1,2,3]), offsets:new Uint32Array([0,1,2]),
      links:new Uint32Array([0,0]), levels:new Uint8Array([12,12]) };
    worker.onmessage({data:preview});
    worker.onmessage({data:{xy:new Float32Array([10,20,30,40]),levels:preview.levels.slice(),offsets:preview.offsets}});
    expect(worker.terminate).toHaveBeenCalledOnce();
    expect(topology.layout).toBe(preview);
    expect(show).toHaveBeenCalledExactlyOnceWith(preview);
    expect(fallback).not.toHaveBeenCalled();
  } finally {
    cancel();
    vi.unstubAllGlobals();
  }
});

function near(actual, expected) {
  expect(actual).toHaveLength(expected.length);
  expected.forEach((x,i) => expect(actual[i]).toBeCloseTo(x,6));
}

it.each([
  [1,.740,1,0], [8,.750,1,0], [73,.822,.824,0], [300,.878,.414,0],
  [1000,.913,.113,0], [3000,.926,0,0], [5000,.926,0,.424], [10000,.926,0,1],
])('calibrates size and surface by full asset count %i independently of zoom', (count,diameter,material,dense) => {
  const style = sphereStyle(count);
  expect(style.radiusRatio*2).toBeCloseTo(diameter,3);
  expect(style.material).toBeCloseTo(material,3);
  expect(style.arcStrength).toBeGreaterThanOrEqual(.45);
  expect(style.arcStrength).toBeLessThanOrEqual(1);
  if (count <= 500) expect(style.arcPointBlend).toBe(1);
  if (count >= 1200) expect(style.arcPointBlend).toBe(0);
  expect(crowding(count,1)).toBeCloseTo(dense,3);
  expect(crowding(count,2)).toBe(0);
});

it('frames the newest asset off center including microsecond and ID ties without fabricating hubs', () => {
  const nodes = chronologicalNodes([
    {assetId:'Z',createdAt:'2026-12-01T00:00:00.125110Z'},
    {assetId:'B',createdAt:'2026-12-01T00:00:00.125112Z'},
    {assetId:'A',createdAt:'2026-12-01T00:00:00.125112Z'},
  ]);
  expect(nodes.at(-1).assetId).toBe('B');
  const topology = smallTopology({nodes,edges:[]},[{x:1,y:4},{x:0,y:-2},{x:-2,y:3}]);
  const {stars} = sphereLayout(topology,topology.layout,0);
  expect(stars.every(s=>s.degree===0&&!s.hub)).toBe(true);
  const home = turn(identity,-.16,-.28);
  for (const current of stars) {
    const [x,y,z] = rotate(current.normal,matrix(overviewOrientation(current,home)));
    expect(z).toBeGreaterThan(.85);
    near([x,y,z],surface(.34/current.shell,-.22/current.shell));
    near([x*current.shell*lens(z),y*current.shell*lens(z)],[.34,-.22]);
  }
  expect(overviewOrientation(undefined,home)).toBe(home);
  const single = smallTopology({nodes:nodes.slice(0,1),edges:[]},[{x:9,y:8}]);
  near(sphereLayout(single,single.layout,1).stars[0].normal,[0,0,1]);
});

it('adapts all 73 isolated assets on the sphere with no added relations', () => {
  const nodes = Array.from({length:73},(_,i)=>({assetId:String(i)}));
  const coords = nodes.map((_,i)=>({x:100*Math.cos(i),y:100*Math.sin(i)}));
  const topology = smallTopology({nodes,edges:[]},coords);
  const {stars} = sphereLayout(topology,topology.layout,3);
  expect(stars).toHaveLength(73);
  expect(stars.some(s=>s.hub)).toBe(false);
  expect(topology.layout.links).toHaveLength(0);
  expect(stars.filter(s=>s.normal[2]>.1).length).toBeGreaterThan(20);
  expect(stars.filter(s=>s.normal[2]<-.1).length).toBeGreaterThan(20);
});

it('distributes a bounded set of real, high-degree lights over a dense sphere', () => {
  const n = 10000;
  const ids = Array.from({length:n},(_,i)=>String(i));
  const display = new Float32Array(n*2);
  for (let i=0;i<n;i++) {
    display[2*i]=Math.sqrt(i)*Math.cos(i);
    display[2*i+1]=Math.sqrt(i)*Math.sin(i);
  }
  const offsets = Uint32Array.from({length:n+1},(_,i)=>5*i);
  const {stars} = sphereLayout({ids},{display,offsets},5);
  const hubs = stars.filter(p=>p.hub);
  expect(hubs).toHaveLength(18);
  for (const a of hubs) for (const b of hubs) {
    if (a!==b) expect(a.normal.reduce((acc,u,i)=>acc+u*b.normal[i],0)).toBeLessThanOrEqual(.925);
  }
});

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
  expect(texels.some((n,i) => i%2 === 1 && n>0)).toBe(true);
  const quiet = surfaceField(stars.map(s => ({...s,degree:0})),16);
  expect(quiet.every((n,i) => i%2 === 0 ? n === texels[i] : n <= texels[i])).toBe(true);
  expect(surfaceField(stars,16)).toEqual(texels);
});

it('keeps isolated and connected assets close to the surface without flattening their depth', () => {
  const ids = Array.from({length:1500},(_,i)=>String(i));
  const display = Float32Array.from({length:2*ids.length},(_,i)=>Math.sin(i*1.7));
  const offsets = Uint32Array.from({length:ids.length+1},(_,i)=>Math.max(0,i-750)*4);
  const {stars} = sphereLayout({ids},{display,offsets},3);
  const radii = stars.map(star=>star.shell);
  expect(Math.min(...radii)).toBeGreaterThanOrEqual(1-.082);
  expect(Math.max(...radii)).toBeLessThanOrEqual(1);
  expect(Math.min(...radii.slice(750))).toBeGreaterThan(Math.min(...radii.slice(0,750)));
  expect(new Set(radii).size).toBe(ids.length);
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

it('装饰性连线不参与点击，节点和画布手势仍可操作', () => {
  const {canvas,view,send,detach} = gestures();
  view.selectEdges = false;
  view.hitNode = x => x < 20 ? {id:3} : null;
  view.hitEdge = vi.fn(() => ({a:3,b:4}));
  send('pointerdown',50);
  send('pointerup',50);
  canvas.onclick();
  expect(view.hitEdge).not.toHaveBeenCalled();
  expect(view.tap).toHaveBeenLastCalledWith(null,null);
  send('pointerdown',10);
  send('pointerup',10);
  canvas.onclick();
  expect(view.tap).toHaveBeenLastCalledWith({id:3},null);
  send('pointerdown',50);
  send('pointermove',65);
  send('pointerup',65);
  canvas.onclick();
  expect(view.move).toHaveBeenCalledWith(null,15,0);
  view.selectEdges = true;
  send('pointerdown',50);
  send('pointerup',50);
  canvas.onclick();
  expect(view.tap).toHaveBeenLastCalledWith(null,{a:3,b:4});
  detach();
});

it('keeps the only real link across the rim and removes it with the hidden endpoint', () => {
  const nodes = [{assetId:'a'}, {assetId:'b'}];
  const topology = smallTopology({nodes,edges:[{sourceId:'a',targetId:'b'}]}, [{x:-50,y:0},{x:50,y:0}]);
  const stroke = vi.fn(function() { return this.globalAlpha; });
  const gradient = () => ({ addColorStop(){} });
  const ctx = {
    createRadialGradient:gradient, createLinearGradient:gradient, stroke,
    fillRect(){}, clearRect(){}, drawImage(){}, save(){}, restore(){}, setTransform(){},
    translate(){}, beginPath(){}, moveTo(){}, lineTo(){}, arc(){}, fill(){},
  };
  const doc = { createElement:()=>({style:{},setAttribute(){},remove(){},removeEventListener(){},getContext:type=>type==='2d' ? ctx : null}),
    addEventListener(){},removeEventListener(){} };
  const bounds = () => ({width:390,height:600,left:0,top:0});
  const canvas = { ownerDocument:doc, getBoundingClientRect:bounds,
    parentElement:{classList:{add(){},remove(){}},getBoundingClientRect:bounds},
    getContext:()=>ctx, getAttribute(){},setAttribute(){},removeAttribute(){},after(){},
    addEventListener(){},removeEventListener(){} };
  ctx.canvas = canvas;
  let frame;
  vi.stubGlobal('ResizeObserver',class { observe(){} disconnect(){} });
  vi.stubGlobal('requestAnimationFrame',callback=>{frame=callback;return 1;});
  vi.stubGlobal('cancelAnimationFrame',()=>{});
  vi.stubGlobal('matchMedia',()=>({matches:true}));
  let view;
  try {
    const events = {stats(){},zoom(){}};
    // 让一个端点转到背面，仍然使用原图谱上同一条关联。
    const camera = {large:true,scale:1,orientation:turn(identity,Math.PI/2,0)};
    view = createLargeCanvas(canvas,topology,events,{camera,layout:topology.layout,titlesVisible:false});
    expect(stroke).toHaveBeenCalledTimes(1);
    expect(stroke.mock.results[0].value).toBeGreaterThan(0);
    stroke.mockClear();
    view.remove(0);
    frame(16);
    expect(stroke).not.toHaveBeenCalled();
  } finally {
    view?.destroy();
    vi.unstubAllGlobals();
  }
});
