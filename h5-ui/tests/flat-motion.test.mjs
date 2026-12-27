import { expect, it } from 'vitest';
import { overviewRadius } from '../../shared-ui/asset-graph/flat-layout.js';
import { createDragStep } from '../../shared-ui/asset-graph/flat-motion.js';
import { adjacency } from '../../shared-ui/asset-graph/layout-core.js';

function fixture(positions, pairs) {
  const ends = Uint32Array.from(pairs);
  const detail = adjacency(positions.length, ends);
  const nodes = positions.map(([x,y],id) => ({id,x,y,degree:detail.offsets[id+1]-detail.offsets[id]}));
  return {nodes, step:createDragStep(nodes[0], nodes, detail, ends)};
}

it('distinguishes common degrees in the 10k overview while keeping dots capped on zoom', () => {
  const sizes = [0, 1, 5, 8, 10, 16, 35].map(degree => overviewRadius(degree, .86, 12) * 2);
  expect(sizes[0]).toBeGreaterThan(1);
  expect(sizes.slice(1).every((d,i) => d > sizes[i])).toBe(true);
  expect(sizes[5] - sizes[3]).toBeGreaterThan(1.5);
  expect(overviewRadius(10_000, 1.2, 12)).toBe(3);
});

it('keeps the dragged point under the finger and propagates tension in both directions', () => {
  const {nodes, step} = fixture([[0,0],[400,0],[0,500],[0,780],[1200,0]], [0,1, 2,0, 2,3]);
  nodes[1].alpha = 0;
  for (let i=1; i<=12; i++) {
    nodes[0].x += 16;
    nodes[0].y -= 12;
    step(.3,nodes[0]);
    expect(nodes[0]).toMatchObject({x:16*i,y:-12*i});
  }
  expect(nodes[1].x).toBeGreaterThan(400);
  expect(nodes[2].y).toBeLessThan(500);
  expect(nodes[3].y).toBeLessThan(780);
  expect(nodes[4]).toMatchObject({x:1200,y:0});
  // The displacement of each neighbor depends on its spring, not just the finger delta.
  expect(Math.abs((nodes[1].x-400)*12 + nodes[1].y*16)).toBeGreaterThan(1);
});

it('releases the main point, then damps the motion without pinning or snapping back', () => {
  const {nodes,step} = fixture([[0,0],[400,0],[0,500],[-350,-400]], [0,1, 2,0, 3,0]);
  const p = nodes[0];
  for (let i=0; i<12; i++) {
    p.x += 15;
    step(.3,p);
  }
  const firstNeighbor = nodes[1].x;
  step(.3,null);
  expect(p.x).toBeLessThan(180);
  expect(p.x).toBeGreaterThan(135);
  expect(nodes[1].x).not.toBe(firstNeighbor);
  for (let energy=.3*.94; energy>.001; energy*=.94) {
    const last = p.x;
    step(energy,null);
    if (energy < .002) expect(Math.abs(p.x-last)).toBeLessThan(.1);
  }
  expect(p.x).toBeGreaterThan(1);
  expect(p.x).toBeLessThan(135);
});

it('leaves the original layout at rest and clears space along the drag path', () => {
  const {nodes,step} = fixture([[0,0],[1000,200],[170,0],[0,600]], [0,1]);
  step(.3,nodes[0]);
  expect(nodes[1].x).toBeCloseTo(1000);
  nodes[0].x = 145;
  step(.3,nodes[0]);
  expect(nodes[2].x).toBeGreaterThan(170);
  expect(nodes[3].y).toBe(600);
});

it('keeps every direct spring on a hub even above the secondary link budget', () => {
  const positions = Array.from({length:2500}, (_,i) => [500, i-1250]);
  const ends = positions.flatMap((_,i) => [0, i+1]);
  const {nodes,step} = fixture([[0,0], ...positions], ends);
  nodes[0].x = -150;
  step(.3,nodes[0]);
  expect(nodes.slice(1).every(p => p.x < 500)).toBe(true);
  step(.3,null);
  expect(nodes[0].x).toBeGreaterThan(-150);
  expect(nodes[0].x).toBeLessThan(0);
});
