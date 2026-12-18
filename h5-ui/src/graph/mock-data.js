import { makeDemo } from './demo.js';
import { buildGraph } from './model.js';

const { Response } = globalThis;
const kinds = ['creative', 'file', 'audio', 'image', 'link'];
const examples = ['访谈笔记', '访谈提纲.pdf'];

// 整个模拟会话只存在这一页。概览、关联和模拟 App 共用一份可编辑数据。
export function createMockFixture(mode) {
  const { nodes, neighbors } = buildGraph(makeDemo());
  const count = mode === 'empty' ? 0 : mode === 'sample' ? 2 : nodes.length;
  const assets = new Map();
  for (let i = 0; i < count; i++) {
    const assetId = '00000000-0000-4000-8000-' + String(i + 1).padStart(12, '0');
    const title = examples[i] ?? nodes[i].title;
    const kind = kinds[i % kinds.length];
    const date = i === 0 ? Date.UTC(2026, 11, 1, 9) : Date.UTC(2026, 11, 2, 8 + i);
    const createdAt = new Date(date).toISOString().replace('.000Z', 'Z');
    assets.set(assetId, { assetId, title, kind, createdAt, index: i });
  }
  // 「访谈笔记」有两页直接关联。第 8 个节点仍是独立资产。
  for (let i = 8; i < 28; i++) {
    neighbors[0].push(i);
    neighbors[i].push(0);
  }
  return { assets, neighbors, notes: nodes };
}

export function failure(status, code) {
  return Response.json({ success: false, error: { code } }, { status });
}

export function graphPage({ assets, neighbors }, params) {
  const focusId = params.get('focusAssetId');
  const focus = assets.get(focusId);
  if (focusId !== null && !focus) return failure(404, 'CONTENT_ASSET_NOT_FOUND');

  const scope = focus ? 'focus' : 'overview';
  const all = Array.from(assets.values());
  const list = focus ? all.filter(a => neighbors[focus.index].includes(a.index)) : all;
  const limit = focus ? 20 : 100;
  // 保留特殊字符，检验 H5 是否只对游标编码一次。
  const cursor = offset => (focusId ?? scope) + '+/' + offset + '=';
  let offset = 0;
  if (params.has('cursor')) {
    offset = list.findIndex((_, i) => cursor(i) === params.get('cursor'));
    if (offset < 0) return failure(400, 'INVALID_PARAMS');
  }
  const page = list.slice(offset, offset + limit);
  if (focus) page.unshift(focus);
  const hasMore = offset + limit < list.length;
  const edges = [];
  for (const source of page) {
    for (const target of page) {
      if (source.assetId >= target.assetId || (focus && source !== focus && target !== focus)) continue;
      if (neighbors[source.index].includes(target.index)) {
        edges.push({ sourceId: source.assetId, targetId: target.assetId });
      }
    }
  }
  return Response.json({ success: true, data: {
    scope, nodes: page.map(({ assetId, title, kind, createdAt }) => ({ assetId, title, kind, createdAt })),
    edges: edges.slice(0, 200), hasMore, nextCursor: hasMore ? cursor(offset + limit) : null,
    nodesTruncated: hasMore, edgesTruncated: edges.length > 200,
  } });
}
