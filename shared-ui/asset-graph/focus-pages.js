// 关联逐页追加。两端已由接口按 ID 规范排序，重复项保留原位，元数据以新页为准。
export function appendFocusPage(previous, next) {
  const nodes = new Map(), edges = new Map();
  for (const page of [previous, next]) {
    for (const node of page.nodes) nodes.set(node.assetId, node);
    for (const edge of page.edges) edges.set(edge.sourceId + '/' + edge.targetId, edge);
  }
  const result = { ...next, nodes: [...nodes.values()], edges: [...edges.values()] };
  if (previous.relatedAssetCount !== undefined) {
    result.relatedAssetCount = Math.max(previous.relatedAssetCount,edges.size);
  }
  // 首屏可能同时触发分页和展示上限，末页的标记仅代表末页。
  if (previous.edgesTruncated) result.edgesTruncated = true;
  return result;
}

// 详情的普通关联按游标遍历。只有第一页展示的低优先级关系可能没有后续游标。
// 仅从本会话的真实全景中取这些边，不跨账号、不重新推断、不替换详情页排序。
export function reconcileFocus(page, focus, overview) {
  // 有首屏总数时直接使用。只在普通分页结束后仍有差额时核对全景。
  if (page.relatedAssetCount !== undefined && (page.hasMore || page.relatedAssetCount===page.edges.length)) return page;
  const { topology, indexes } = overview ?? {};
  if (topology?.totalEdges > topology.priorities.length) return page;
  const at = indexes?.get(focus);
  if (at === undefined || !topology?.ends || (!page.hasMore && !page.edgesTruncated)) return page;
  const available = new Set(page.nodes.map(n => n.assetId));
  const { ends, ids, priorities } = topology;
  const missing = [];
  let total = 0, matched = 0;
  for (let i = 0; i < ends.length; i += 2) {
    const a = ends[i], b = ends[i+1];
    if (a !== at && b !== at) continue;
    total++;
    const id = ids[a === at ? b : a];
    if (available.has(id)) matched++;
    else if (!page.hasMore && priorities[i/2] === 1) missing.push(id);
  }
  // 全景与详情之间可能发生增删，数据不一致时不要沿用旧快照的数字。
  if (page.relatedAssetCount !== undefined && page.relatedAssetCount!==total) return page;
  if (matched !== page.edges.length || (page.hasMore ? total<=matched : total!==matched+missing.length)) return page;
  return { ...page, relatedAssetCount:total, extraIds:missing };
}

export async function supplementFocus(api, page, focus, signal) {
  const batch = page.extraIds.slice(0,100);
  const byId = new Map((await api.assets(batch,signal)).map(node=>[node.assetId,node]));
  // 批查会再次校验可见性。已不可见的资产及其连线一起略过。
  const nodes = batch.map(id=>byId.get(id)).filter(Boolean);
  const edges = nodes.map(({assetId})=>({
    sourceId:focus<assetId?focus:assetId, targetId:focus<assetId?assetId:focus, displayPriority:1,
  }));
  const extraIds = page.extraIds.slice(batch.length);
  return {
    ...page, nodes:[...page.nodes,...nodes], edges:[...page.edges,...edges],
    extraIds, relatedAssetCount:page.edges.length+edges.length+extraIds.length, edgesTruncated:!!extraIds.length,
  };
}
