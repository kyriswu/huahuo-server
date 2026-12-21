// 只影响配色。用平均邻居数调高密集图的门槛，孤立点和普通节点保留银灰色。
export function nodeEmphasis(count, totalDegree) {
  const warm = Math.max(2, Math.floor(totalDegree / Math.max(1, count)) + 1);
  return { warm, bright: Math.max(3, warm + 1) };
}
