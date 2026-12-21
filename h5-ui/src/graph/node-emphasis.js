// 只影响绘制。图越密，背景线和光晕越克制，点选仍使用原始命中半径。
export function nodeEmphasis(count, totalDegree) {
  const average = totalDegree / Math.max(1, count);
  const warm = Math.max(2, Math.floor(average) + 1);
  const bright = warm + 1;
  const density = Math.max(0, Math.min(1, (average - 1) / 2));
  return { warm, bright, density, edgeOpacity: .61 - .34 * density };
}
