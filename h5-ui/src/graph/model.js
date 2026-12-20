// 资产 ID 用于识别两端，数组下标只在当前图内有效。每条线只存一次，两端都能找到对方。
export function buildGraph({ nodes, edges: links }) {
  const index = new Map(nodes.map((node, i) => [node.assetId, i]));
  const neighbors = nodes.map(() => []);
  const edges = [];
  const seen = new Map();
  for (const { sourceId, targetId, evidence, displayPriority = 2 } of links) {
    const a = index.get(sourceId);
    const b = index.get(targetId);
    if (a === undefined || b === undefined || a === b) continue;
    const key = `${Math.min(a, b)}:${Math.max(a, b)}`;
    const existing = seen.get(key);
    if (existing) {
      existing.displayPriority |= displayPriority;
      continue;
    }
    const edge = { a, b, evidence: evidence?.trim() ?? '', displayPriority };
    seen.set(key, edge);
    edges.push(edge);
    neighbors[a].push(b);
    neighbors[b].push(a);
  }
  return { nodes, edges, neighbors };
}

export function sliceGraph(graph, focus = null) {
  if (focus === null) return { ids: graph.nodes.map((_, i) => i), edges: graph.edges };
  // 邻居之间的连线不属于焦点的直接关联。
  return {
    ids: [focus, ...graph.neighbors[focus]],
    edges: graph.edges.filter(({ a, b }) => a === focus || b === focus),
  };
}

// App 的生长动画按创建时间排序，同一时间按稳定的资产 ID 排序。
export function chronologicalNodes(nodes) {
  return [...nodes].sort((a, b) =>
    Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.assetId.localeCompare(b.assetId));
}
