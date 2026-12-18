import { describe, expect, it } from 'vitest';
import { buildGraph, makeDemo, sliceGraph } from '../../h5-ui/src/graph/model.js';
import { createLayout, growthFrame, radius } from '../../h5-ui/src/graph/layout.js';

describe('H5 知识图谱', () => {
  it('回放按两端出现的时刻计数，两端随线长大，孤立点保留基础大小', () => {
    const graph = makeDemo();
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
    const graph = makeDemo();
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
        { sourceId: 'b', targetId: 'a' },
        { sourceId: 'a', targetId: 'b' },
        { sourceId: 'a', targetId: 'a' },
        { sourceId: 'a', targetId: 'missing' },
        { sourceId: 'missing', targetId: 'c' },
      ],
    });
    expect(graph.nodes).toEqual(nodes);
    expect(graph.edges).toEqual([{ a: 0, b: 1, evidence: '共同讨论复购' }]);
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
    const graph = makeDemo();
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
