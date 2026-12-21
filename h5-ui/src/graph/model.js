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

// 概览按创建时间排序，同一时间按稳定的资产 ID 排序。
export function chronologicalNodes(nodes) {
  // 服务端保留六位小数。Date.parse 只精确到毫秒，同毫秒内仍需比对微秒。
  const micros = time => Number(/\.\d{3}(\d{3})Z$/.exec(time)?.[1] ?? 0);
  return [...nodes].sort((a, b) =>
    Date.parse(a.createdAt) - Date.parse(b.createdAt) ||
    micros(a.createdAt) - micros(b.createdAt) || a.assetId.localeCompare(b.assetId));
}
