// 只影响绘制。图越密，背景线和光晕越克制，点选仍使用原始命中半径。
export function nodeEmphasis(count, totalDegree) {
  const average = totalDegree / Math.max(1, count);
  const warm = Math.max(2, Math.floor(average) + 1);
  const bright = warm + 1;
  const density = Math.max(0, Math.min(1, (average - 1) / 2));
  return { warm, bright, density, edgeOpacity: .61 - .34 * density };
}

// 普通画布和 WebGL 上层共用连续衰减的实芯亮点。
export function paintLight(ctx, x, y, radius, reach, intensity) {
  const glow = ctx.createRadialGradient(x, y, 0, x, y, radius + reach);
  const edge = radius / (radius + reach);
  glow.addColorStop(0, '#fffaf0');
  glow.addColorStop(edge * .62, '#ffe9c7');
  glow.addColorStop(edge * .94, '#ffad57');
  glow.addColorStop(edge, `rgba(255, 156, 64, ${intensity})`);
  glow.addColorStop(edge + (1 - edge) * .26, `rgba(254, 142, 53, ${intensity * .32})`);
  glow.addColorStop(1, 'rgba(252, 130, 36, 0)');
  ctx.fillStyle = glow;
  const size = radius + reach;
  ctx.fillRect(x - size, y - size, 2 * size, 2 * size);
}
