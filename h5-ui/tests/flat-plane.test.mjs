import { expect, it } from 'vitest';
import { createPlaneStep, settlePlane } from '../../shared-ui/asset-graph/flat-fast-force.js';
import { createSpacing } from '../../shared-ui/asset-graph/flat-spacing.js';

it('settles arbitrary data and keeps the connected hub bounded during a drag', () => {
  const count = 2200;
  const ends = Uint32Array.from({length:2*(count-1)}, (_,i) => i%2 ? (i+1)/2 : 0);
  const nodes = settlePlane(count, ends);
  expect(nodes[0].degree).toBe(count-1);
  expect(nodes[1].degree).toBe(1);
  const step = createPlaneStep(nodes, ends);
  const held = nodes[1];
  const target = held.x + 800;
  held.x = target;
  const before = nodes[0].x;
  for (let i=0; i<30; i++) step(.3,held);
  expect(held.x).toBe(target);
  expect(nodes[0].x).not.toBe(before);
  expect(nodes.every(p=>Math.hypot(p.x,p.y)<5000)).toBe(true);
  step(.3);
  expect(held.x).not.toBe(target);
});

it('separates adjacent visible dots, keeps a held dot pinned and reuses offsets during redraws', () => {
  const spread = createSpacing(2);
  const dots = () => [100,101].map((sx,id)=>({id,sx,sy:100,r:2,alpha:1}));
  const points = dots();
  spread(points,402,874,1,points[0]);
  expect(points[0].sx).toBe(100);
  expect(points[1].sx).toBeGreaterThan(109);
  const redraw = dots();
  spread(redraw,402,874,1,null,false);
  for (const p of redraw) {
    expect(p.sx).toBeCloseTo(points[p.id].sx, 9);
    expect(p.sy).toBeCloseTo(points[p.id].sy, 9);
  }
});
