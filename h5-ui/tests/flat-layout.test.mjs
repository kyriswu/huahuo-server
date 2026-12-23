import { afterEach, expect, it, vi } from 'vitest';
import { adjacency } from '../src/graph/layout-core.js';
import { dotScale, layerOpacity, overviewRadius, prepareFlatLayout } from '../src/graph/flat-layout.js';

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

it('initializes natural positions off-thread and keeps all 1,500 points and 3,000 distinct links', async () => {
  const pairs = [];
  for (let i = 0; i < 1320; i++) {
    for (let k = 1; k <= (i < 360 ? 3 : 2); k++) pairs.push(i, (i + k) % 1320);
  }
  const input = fixture(1500, pairs);
  const before = globalThis.structuredClone(input);
  vi.stubGlobal('onmessage', null);
  vi.stubGlobal('postMessage', vi.fn());
  await import('../src/graph/flat-worker.js');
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
  expect(visible(1)).toHaveLength(180);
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
  expect(nodes[0]).toMatchObject({ id: 0, x: 1, y: 2, degree: 3 });
  expect(layers).toEqual([{ start: -Infinity, edges: [{a: 0, b: 1}, {a: 0, b: 2}] }]);
  nodes[0].x = 120;
  expect(input.layout.xy[0]).toBe(1);
});

it('reuses the large graph without starting another simulation or sharing mutable coordinates', async () => {
  const worker = vi.fn();
  vi.stubGlobal('Worker', worker);
  const input = fixture(2001, [0, 1]);
  const { nodes, step } = await prepare(input);
  expect(worker).not.toHaveBeenCalled();
  expect(step).toBeNull();
  expect(nodes[1]).toEqual({ id: 1, x: 3, y: 4, degree: 1 });
  nodes[1].x = 7;
  expect(input.layout.xy[2]).toBe(3);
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
