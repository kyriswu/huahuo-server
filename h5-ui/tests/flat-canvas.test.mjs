import { afterEach, expect, it, vi } from 'vitest';
import { adjacency } from '../../shared-ui/asset-graph/layout-core.js';
import { prepareFlatLayout, completeFlatLayout } from '../../shared-ui/asset-graph/flat-layout.js';
import { createFlatCanvas } from '../../shared-ui/asset-graph/flat-canvas.js';

afterEach(() => vi.unstubAllGlobals());

function surface() {
  let draw;
  vi.stubGlobal('requestAnimationFrame',callback=>{draw=callback;return 1;});
  vi.stubGlobal('cancelAnimationFrame',()=>{draw=null;});
  vi.stubGlobal('ResizeObserver',class { observe() {} disconnect() {} });
  const ctx = {setTransform(){},clearRect(){},beginPath(){},arc(){},fill(){},
    stroke(){},moveTo(){},lineTo(){},createLinearGradient:()=>({addColorStop(){}})};
  const canvas = {
    getContext:()=>ctx,ownerDocument:{addEventListener(){},removeEventListener(){}},
    getBoundingClientRect:()=>({left:0,top:0,width:390,height:600}),
    setPointerCapture(){},hasPointerCapture:()=>false,
    addEventListener(){},removeEventListener(){},
  };
  const events = {stats:vi.fn(),zoom(){},homeChanged(){},indicate(){},selectionTop:()=>600,tap(){},play(){}};
  const frame = time => {
    const next = draw;
    draw = null;
    next?.(time);
  };
  const pointer = (x,y,type) => ({button:0,pointerId:1,pointerType:'touch',clientX:x,clientY:y,type});
  return {canvas,frame,events,pointer};
}

it('installs completed relationships without replacing points, changing the camera or interrupting a gesture',async()=>{
  const ids = ['a','b','c','d'];
  const ends = Uint32Array.of(0,1);
  const topology = {ids,ends,degrees:Uint32Array.of(2,1,1,0),totalEdges:2};
  const layout = {xy:Float32Array.of(0,0,-100,0,100,0,0,100),levels:Uint8Array.of(12,12,12,12),
    ...adjacency(ids.length,ends)};
  const model = await new Promise(resolve=>prepareFlatLayout(topology,layout,resolve));
  const complete = await new Promise(resolve=>completeFlatLayout(topology,model,resolve,async()=>({
    ids,ends:Uint32Array.of(0,1,0,2),
  })));
  const {canvas,frame,events,pointer} = surface();
  const view = createFlatCanvas(canvas,topology,events,{model,layout,metadata:new Map(),titlesVisible:false});
  frame(16);
  const anchor = model.nodes[0];
  // Preserve the offset of an already dragged asset.
  anchor.x += 12;
  view.select(0);
  view.change(1.3);
  frame(32);
  expect(view.associationCount(0)).toBe(2);
  expect(events.stats).toHaveBeenCalledExactlyOnceWith({count:4,links:2});
  canvas.onpointerdown(pointer(10,20,'pointerdown'));
  canvas.onpointermove(pointer(30,35,'pointermove'));
  frame(48);
  const before = view.snapshot();
  const positions = model.nodes.map(({x,y})=>[x,y]);
  const overview = model.layers[0];
  view.completeRelations(complete);
  frame(64);
  expect(model.ends).toBe(ends);
  canvas.onpointerup(pointer(30,35,'pointerup'));
  frame(80);
  expect(view.snapshot()).toEqual(before);
  expect(model.nodes[0]).toBe(anchor);
  expect(model.nodes.map(({x,y})=>[x,y])).toEqual(positions);
  expect(model.layers[0]).toBe(overview);
  expect(model.ends).toEqual(Uint32Array.of(0,1,0,2));
  expect(model.nodes[2].lit).toBe(0);
  frame(200);
  expect(model.nodes[2].lit).toBeCloseTo(.5);
  frame(320);
  expect(model.nodes[2].lit).toBe(1);
  expect(view.associationCount(0)).toBe(2);
  expect(topology.ends).toBe(ends);
  view.destroy();
});
