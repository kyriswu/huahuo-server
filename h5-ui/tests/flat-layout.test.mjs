import { afterEach, expect, it, vi } from 'vitest';
import { adjacency } from '../../shared-ui/asset-graph/layout-core.js';
import { dotScale, layerOpacity, overviewRadius, prepareFlatLayout } from '../../shared-ui/asset-graph/flat-layout.js';

afterEach(() => vi.unstubAllGlobals());

function fixture(count, pairs) {
  const ids = Array.from({length: count}, (_, i) => String(i));
  const ends = Uint32Array.from(pairs);
  const xy = Float32Array.from({length: count * 2}, (_, i) => i + 1);
  return { topology: { ids, ends }, layout: { xy, ...adjacency(count, ends) } };
}

function prepare({ topology, layout }) {
  return new Promise(resolve => prepareFlatLayout(topology, layout, resolve));
}

it('grows dots gently with the zoom buttons and caps the diameter at six CSS pixels', () => {
  expect(dotScale(1)).toBe(1);
  expect(dotScale(1.3)).toBeCloseTo(1.02);
  expect(dotScale(100)).toBeCloseTo(1.2);
  expect(overviewRadius(0, 1)).toBeGreaterThan(0);
  expect(overviewRadius(4, 1)).toBeGreaterThan(overviewRadius(1, 1));
  expect(overviewRadius(49_999, dotScale(100))).toBe(3);
});

it('projects the shared layout off-thread and keeps all 1,500 points and 3,000 distinct links', async () => {
  const pairs = [];
  for (let i = 0; i < 1320; i++) {
    for (let k = 1; k <= (i < 360 ? 3 : 2); k++) pairs.push(i, (i + k) % 1320);
  }
  const input = fixture(1500, pairs);
  const before = globalThis.structuredClone(input);
  vi.stubGlobal('onmessage', null);
  vi.stubGlobal('postMessage', vi.fn());
  await import('../../shared-ui/asset-graph/flat-worker.js');
  vi.stubGlobal('Worker', class {
    postMessage(data) {
      globalThis.onmessage({ data });
      this.onmessage({ data: globalThis.postMessage.mock.calls[0][0] });
    }
    terminate() {}
  });
  const { nodes, layers, step } = await prepare(input);
  expect(nodes).toHaveLength(1500);
  const radii = nodes.filter(p => !p.degree).map(p => Math.hypot(p.x, p.y));
  expect(radii).toHaveLength(180);
  expect(Math.max(...radii) - Math.min(...radii)).toBeGreaterThan(400);
  const visible = zoom => layers.filter(layer => layerOpacity(layer.start, Math.log2(zoom)) > 0)
    .flatMap(layer => layer.edges);
  expect(visible(1).length).toBeGreaterThan(0);
  expect(visible(1).length).toBeLessThanOrEqual(50);
  expect(visible(2).length).toBeGreaterThan(180);
  expect(visible(4).length).toBeLessThan(3000);
  expect(visible(8)).toHaveLength(3000);
  expect(new Set(visible(8).map(({a, b}) => a * 1500 + b)).size).toBe(3000);
  const held = nodes[0];
  held.x += 20;
  const x = held.x;
  step(.3, held);
  expect(held.x).toBe(x);
  step(.3);
  expect(held.x).not.toBe(x);
  expect(input).toEqual(before);
});

it('falls back to independent coordinates on a worker error and uses the full degrees from the service', async () => {
  vi.stubGlobal('Worker', class {
    postMessage() { this.onerror(new globalThis.Event('error')); }
    terminate() {}
  });
  const input = fixture(4, [0, 1, 0, 2]);
  input.topology.degrees = Uint32Array.of(3, 1, 1, 1);
  const { nodes, layers } = await prepare(input);
  expect(nodes[0]).toMatchObject({ id: 0, x: 0, y: 0, degree: 3 });
  expect(layers).toHaveLength(1);
  expect(layers[0].start).toBe(-Infinity);
  expect(layers[0].edges.toSorted((p,q) => p.b-q.b)).toEqual([{a:0,b:1},{a:0,b:2}]);
  nodes[0].x = 120;
  expect(input.layout.xy[0]).toBe(1);
});

it('uses the shared display layout without a simulation or mutable shared coordinates on large graphs', async () => {
  vi.stubGlobal('Worker',undefined);
  const input = fixture(2001, [0, 1]);
  const layout = input.layout;
  layout.display = layout.xy.slice().reverse();
  const original = globalThis.structuredClone(input);
  const { nodes, radius, step } = await prepare(input);
  expect(step).toBeNull();
  expect(nodes[1]).toMatchObject({ id: 1, degree: 1 });
  expect(nodes[1].x).toBeGreaterThan(0);
  expect(nodes.every(p => Math.hypot(p.x,p.y)<=radius+.001)).toBe(true);
  nodes[1].x = 7;
  expect(input).toEqual(original);
});

it('retains every isolated asset without creating a single connection', async () => {
  const input = fixture(73,[]);
  input.layout.xy.fill(0);
  const {nodes,layers,radius} = await prepare(input);
  expect(new Set(nodes.map(p=>p.id)).size).toBe(73);
  expect(new Set(nodes.map(p=>p.x+','+p.y)).size).toBe(73);
  expect(layers.flatMap(l=>l.edges)).toEqual([]);
  expect(nodes.every(p=>Math.hypot(p.x,p.y)<=radius+.001)).toBe(true);
});

it('uses only real edges for the small overview and retains cycles in later layers', async () => {
  const {nodes,layers}=await prepare(fixture(4,[0,1,1,2,2,0,2,3]));
  expect(layers[0].edges).toHaveLength(3);
  expect(layers.flatMap(l=>l.edges)).toHaveLength(4);
  expect(nodes[2]).toMatchObject({x:0,y:0,degree:3});
});

it('ignores a late result after switching away from the flat view', async () => {
  let deliver;
  const terminate = vi.fn(), ready = vi.fn();
  vi.stubGlobal('Worker', class {
    postMessage() { deliver = this.onmessage; }
    terminate() { terminate(); }
  });
  const { topology, layout } = fixture(2, [0, 1]);
  const cancel = prepareFlatLayout(topology, layout, ready);
  await Promise.resolve();
  cancel();
  deliver({ data: [] });
  expect(terminate).toHaveBeenCalledOnce();
  expect(ready).not.toHaveBeenCalled();
});

it('keeps the overview readable and every real association available on zoom', async () => {
  const edges = [];
  for (let a=0; a<100; a++) {
    for (let k=1; k<=10; k++) edges.push(a,(a+k)%100);
  }
  const input = fixture(100,edges);
  const {nodes,layers} = await prepare(input);
  const overview = layers[0].edges;
  expect(overview.length).toBeGreaterThan(0);
  expect(overview.length).toBeLessThanOrEqual(15);
  const side = (p,q,r) => (q.x-p.x)*(r.y-p.y)-(q.y-p.y)*(r.x-p.x);
  for (const {a,b} of overview) for (const {a:u,b:v} of overview) {
    const p = nodes[a], q = nodes[b], r = nodes[u], s = nodes[v];
    expect(side(p,q,r)*side(p,q,s)<0 && side(r,s,p)*side(r,s,q)<0).toBe(false);
  }
  const restored = layers.flatMap(layer => layer.edges.map(e => e.a*100+e.b));
  expect(restored).toHaveLength(1000);
  expect(new Set(restored)).toEqual(new Set(Array.from({length:1000}, (_,i) => edges[2*i]*100 + edges[2*i+1])));
});
