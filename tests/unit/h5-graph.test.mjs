import { describe, expect, it, vi } from 'vitest';
import { buildGraph, sliceGraph } from '../../h5-ui/src/graph/model.js';
import { makeDemo } from '../../h5-ui/src/graph/demo.js';
import { createLayout, createOverviewLayout, growthFrame, radius } from '../../h5-ui/src/graph/layout.js';
import { createCanvas } from '../../h5-ui/src/graph/canvas.js';

describe('H5 知识图谱', () => {
  it('空图允许挂载，并返回零节点、零条关系', () => {
    const graph = buildGraph({ nodes: [], edges: [] });
    const layout = createLayout(graph);
    expect(layout.nodes).toEqual([]);
    expect(growthFrame(layout, Infinity)).toEqual({ count: 0, links: 0, done: true });
  });

  it('释放 Canvas 实例时停止帧回调、尺寸监听和手势监听', () => {
    const requestFrame = vi.fn(() => 42);
    const cancelFrame = vi.fn();
    const observe = vi.fn();
    const disconnect = vi.fn();
    const canvas = {
      getContext: () => ({ setTransform: vi.fn(), clearRect: vi.fn() }),
      getBoundingClientRect: () => ({ width: 320, height: 240 }),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    const events = { zoom: vi.fn(), stats: vi.fn(), tap: vi.fn(), play: vi.fn() };
    let resize;
    vi.stubGlobal('requestAnimationFrame', requestFrame);
    vi.stubGlobal('cancelAnimationFrame', cancelFrame);
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback) { resize = callback; }
      observe = observe;
      disconnect = disconnect;
    });
    try {
      const view = createCanvas(canvas, buildGraph({ nodes: [], edges: [] }), events);
      expect(events.zoom).toHaveBeenCalledWith(expect.any(Number), 100, false);
      expect(observe).toHaveBeenCalledWith(canvas);
      expect(requestFrame).toHaveBeenCalledTimes(1);
      view.destroy();
      expect(cancelFrame).toHaveBeenCalledWith(42);
      expect(disconnect).toHaveBeenCalledTimes(1);
      expect(canvas.removeEventListener).toHaveBeenCalledWith('wheel', canvas.addEventListener.mock.calls[0][1]);
      expect(canvas.onpointermove).toBeNull();
      resize();
      expect(requestFrame).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('等待可见尺寸后才绘制，尺寸和像素密度不变时不重置画布', () => {
    let box = { width: 0, height: 0 }, resize, draw;
    const requestFrame = vi.fn(callback => { draw = callback; return 1; });
    const ctx = {
      setTransform: vi.fn(), clearRect: vi.fn(), beginPath: vi.fn(), stroke: vi.fn(), setLineDash: vi.fn(),
    };
    const canvas = {
      getContext: () => ctx, getBoundingClientRect: () => box,
      width: 300, height: 150,
      addEventListener: vi.fn(), removeEventListener: vi.fn(),
    };
    const events = { zoom: vi.fn(), stats: vi.fn() };
    vi.stubGlobal('devicePixelRatio', 2);
    vi.stubGlobal('requestAnimationFrame', requestFrame);
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback) { resize = callback; }
      observe() {}
      disconnect() {}
    });
    try {
      const view = createCanvas(canvas, buildGraph({ nodes: [], edges: [] }), events);
      expect(requestFrame).not.toHaveBeenCalled();
      expect(ctx.setTransform).not.toHaveBeenCalled();
      box = { width: 320, height: 240 };
      resize();
      expect([canvas.width, canvas.height]).toEqual([640, 480]);
      expect(requestFrame).toHaveBeenCalledTimes(1);
      draw(16);
      const requested = requestFrame.mock.calls.length;
      resize();
      expect(ctx.setTransform).toHaveBeenCalledTimes(1);
      expect(requestFrame).toHaveBeenCalledTimes(requested);
      vi.stubGlobal('devicePixelRatio', 3);
      resize();
      expect([canvas.width, canvas.height]).toEqual([960, 720]);
      expect(ctx.setTransform).toHaveBeenCalledTimes(2);
      view.destroy();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('连续缩放时保留文字及选中节点描边，停手后恢复并释放计时器', () => {
    const ctx = {
      setTransform: vi.fn(), clearRect: vi.fn(), beginPath: vi.fn(),
      moveTo: vi.fn(), lineTo: vi.fn(), stroke: vi.fn(), arc: vi.fn(), fill: vi.fn(), setLineDash: vi.fn(),
      measureText: () => ({ width: 40 }), strokeText: vi.fn(), fillText: vi.fn(),
    };
    const canvas = {
      getContext: () => ctx, getBoundingClientRect: () => ({ width: 640, height: 480 }),
      addEventListener: vi.fn(), removeEventListener: vi.fn(),
    };
    const graph = buildGraph({
      nodes: [{ assetId: 'a', title: '甲' }, { assetId: 'b', title: '乙' }],
      edges: [{ sourceId: 'a', targetId: 'b' }],
    });
    let draw, time = 0;
    const requestFrame = vi.fn(callback => { draw = callback; return 1; });
    function paint() {
      const callback = draw;
      draw = null;
      if (callback) callback(time += 17);
    }
    function settle() {
      for (let i = 0; i < 12; i++) paint();
    }
    vi.useFakeTimers();
    vi.stubGlobal('requestAnimationFrame', requestFrame);
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      disconnect() {}
    });
    try {
      const view = createCanvas(canvas, graph, { zoom: vi.fn(), stats: vi.fn() });
      view.select(0);
      settle();
      ctx.strokeText.mockClear();
      ctx.fillText.mockClear();
      view.change(.8);
      settle();
      expect(ctx.fillText.mock.calls.map(([title]) => title)).toEqual(['乙', '甲']);
      expect(ctx.strokeText.mock.calls.map(([title]) => title)).toEqual(['甲']);

      ctx.strokeText.mockClear();
      vi.advanceTimersByTime(80);
      view.change(.9);
      paint();
      vi.advanceTimersByTime(20);
      expect(draw).toBeNull();
      vi.advanceTimersByTime(80);
      paint();
      expect(ctx.strokeText.mock.calls.map(([title]) => title)).toEqual(['甲', '乙', '甲']);

      view.change(1.1);
      view.destroy();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('恢复视角时按资产 ID 而非数组下标复用拖动坐标', () => {
    const graph = buildGraph({
      nodes: [{ assetId: 'b', title: '乙' }, { assetId: 'a', title: '甲' }, { assetId: 'c', title: '丙' }],
      edges: [],
    });
    const initial = createOverviewLayout(graph);
    const camera = {
      cx: 20, cy: 40, scale: 1.4, fitted: false, labelAlpha: .5,
      positions: new Map([['a', { x: 12, y: 34 }], ['b', { x: 56, y: 78 }]]),
    };
    const canvas = {
      getContext: () => ({ setTransform: vi.fn(), clearRect: vi.fn() }),
      getBoundingClientRect: () => ({ width: 320, height: 240 }),
      addEventListener: vi.fn(), removeEventListener: vi.fn(),
    };
    vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1));
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      disconnect() {}
    });
    try {
      const view = createCanvas(canvas, graph, { zoom: vi.fn(), stats: vi.fn() }, null, camera, initial.layout);
      expect(view.snapshot()).toMatchObject({ cx: 20, cy: 40, scale: 1.4, fitted: false, labelAlpha: .5 });
      const positions = view.snapshot().positions;
      expect(positions.get('a')).toEqual({ x: 12, y: 34 });
      expect(positions.get('b')).toEqual({ x: 56, y: 78 });
      expect(positions.get('c')).toEqual({ x: initial.snapshot.positions[2][0], y: initial.snapshot.positions[2][1] });
      expect(initial.snapshot.positions[0]).not.toEqual([56, 78, 0, 0]);
      view.destroy();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('仅复用拓扑一致的初始布局快照，拖动、改名及无效快照不会污染布局', () => {
    const nodes = [{ assetId: 'a', title: '甲' }, { assetId: 'b', title: '乙' }, { assetId: 'c', title: '丙' }];
    const edges = [{ sourceId: 'a', targetId: 'b' }, { sourceId: 'b', targetId: 'c' }];
    const graph = buildGraph({ nodes, edges });
    const { layout, snapshot } = createOverviewLayout(graph);
    const originalX = snapshot.positions[0][0];
    // 用不同于力导向结果的坐标验证确实走了复用路径。
    const positions = snapshot.positions.map(([x, y, vx, vy]) => [x + 10, y, vx, vy]);
    const seeded = { ...snapshot, positions };
    const renamed = buildGraph({ nodes: nodes.map(n => ({ ...n, title: n.title + '更新' })), edges });
    const reused = createOverviewLayout(renamed, seeded);
    expect(reused.snapshot).toEqual(seeded);
    expect(reused.snapshot.positions).not.toBe(positions);
    layout.nodes[0].x += 200;
    reused.layout.nodes[0].x -= 200;
    expect(snapshot.positions[0][0]).toBe(originalX);
    expect(reused.snapshot.positions[0][0]).toBe(positions[0][0]);

    const changed = buildGraph({ nodes, edges: [{ sourceId: 'a', targetId: 'c' }] });
    const reordered = buildGraph({ nodes: [...nodes].reverse(), edges });
    const reorderedEdges = buildGraph({ nodes, edges: [...edges].reverse() });
    for (const next of [changed, reordered, reorderedEdges]) {
      expect(createOverviewLayout(next, seeded).snapshot).toEqual(createOverviewLayout(next).snapshot);
    }
    const invalid = { ...seeded, positions: [[NaN, 0, 0, 0], ...positions.slice(1)] };
    expect(createOverviewLayout(graph, invalid).snapshot).toEqual(snapshot);
    nodes[0].assetId = 'new-a';
    const replaced = buildGraph({ nodes, edges: [{ sourceId: 'new-a', targetId: 'b' }, edges[1]] });
    expect(createOverviewLayout(replaced, seeded).snapshot).toEqual(createOverviewLayout(replaced).snapshot);
  });

  it('回放按两端出现的时刻计数，两端随线长大，孤立点保留基础大小', () => {
    const graph = buildGraph(makeDemo());
    const layout = createLayout(graph, 0);
    expect(growthFrame(layout, 100)).toEqual({ count: 1, links: 0, done: false });
    expect(layout.points[0].visibleDegree).toBe(0);
    expect(growthFrame(layout, 200)).toEqual({ count: 2, links: 1, done: false });
    expect(layout.points[0].visibleDegree).toBe(1);
    expect(layout.points[1].visibleDegree).toBe(1);
    expect(growthFrame(layout, 1600)).toEqual({ count: 7, links: 6, done: true });
    expect(layout.points[0].visibleDegree).toBe(6);
    expect(radius(6, 1)).toBeGreaterThan(radius(5, 1));
    expect(radius(0, 1)).toBeGreaterThan(0);
    const single = createLayout(graph, 7);
    expect(growthFrame(single, 500)).toEqual({ count: 1, links: 0, done: true });
  });

  it('全图布局有限且接近圆形，切换到局部图独立计算连线数', () => {
    const graph = buildGraph(makeDemo());
    const full = createLayout(graph);
    const xs = full.nodes.map(p => p.x), ys = full.nodes.map(p => p.y);
    const ratio = (Math.max(...xs) - Math.min(...xs)) / (Math.max(...ys) - Math.min(...ys));
    expect(ratio).toBeGreaterThan(.9);
    expect(ratio).toBeLessThan(1.1);
    expect(growthFrame(full, 9500)).toEqual({ count: 300, links: 540, done: true });
    const local = createLayout(graph, 1);
    expect(local.points[0].degree).toBe(1);
    expect(full.points[0].degree).toBe(6);
    expect(full.points[7].degree).toBe(0);
  });

  it('同名资产按 ID 分开，反向及重复命中只连一次，忽略自连和不存在的端点', () => {
    const nodes = ['a', 'b', 'c'].map(assetId => ({ assetId, title: '同名' }));
    const graph = buildGraph({
      nodes,
      edges: [
        { sourceId: 'a', targetId: 'b', evidence: '共同讨论复购' },
        { sourceId: 'b', targetId: 'a', displayPriority: 1 },
        { sourceId: 'a', targetId: 'b' },
        { sourceId: 'a', targetId: 'a' },
        { sourceId: 'a', targetId: 'missing' },
        { sourceId: 'missing', targetId: 'c' },
      ],
    });
    expect(graph.nodes).toEqual(nodes);
    expect(graph.edges).toEqual([{ a: 0, b: 1, evidence: '共同讨论复购', displayPriority: 3 }]);
    expect(graph.neighbors).toEqual([[1], [0], []]);
  });

  it('只看关联时，焦点排在第一位，不带出邻居之间的线或下一层资产', () => {
    const graph = buildGraph({
      nodes: ['a', 'b', 'c', 'd'].map(assetId => ({ assetId })),
      edges: [
        { sourceId: 'c', targetId: 'b' },
        { sourceId: 'b', targetId: 'a' },
        { sourceId: 'c', targetId: 'a' },
        { sourceId: 'a', targetId: 'd' },
      ],
    });
    const local = sliceGraph(graph, 1);
    expect(local.ids).toEqual([1, 2, 0]);
    expect(local.edges).toEqual(graph.edges.slice(0, 2));
    expect(sliceGraph(graph).edges).toHaveLength(4);
  });

  it('保留 300 份示例资产和 540 条直连，A 可连入第六份资产，H 独立', () => {
    const graph = buildGraph(makeDemo());
    const full = sliceGraph(graph, null);
    expect(full.ids).toHaveLength(300);
    expect(full.edges).toHaveLength(540);
    expect(full.edges.every(edge => edge.evidence === '')).toBe(true);
    expect(graph.nodes[0].title).toBe('秋季选题会');
    expect(sliceGraph(graph, 0).ids).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(sliceGraph(graph, 0).edges).toHaveLength(6);
    expect(sliceGraph(graph, 1).ids).toEqual([1, 0]);
    expect(graph.nodes[7].title).toBe('春日计划 · 拍摄');
    expect(sliceGraph(graph, 7)).toEqual({ ids: [7], edges: [] });
    expect(graph.neighbors[8]).toContain(2);
    expect(graph.neighbors[20]).toContain(8);
    expect(graph.neighbors[299]).toEqual([296, 298]);
  });
});
