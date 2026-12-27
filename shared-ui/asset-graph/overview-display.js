// 只改变密集概览的显示坐标，保留原下标。少量点沿用力导向布局的自然外形。
export function overviewDisplay(xy) {
  const count = xy.length / 2;
  if (count < 500) return xy;
  let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity;
  let cx = 0, cy = 0;
  for (let i = 0; i < xy.length; i += 2) {
    left = Math.min(left, xy[i]);
    right = Math.max(right, xy[i]);
    top = Math.min(top, xy[i + 1]);
    bottom = Math.max(bottom, xy[i + 1]);
    cx += xy[i];
    cy += xy[i + 1];
  }
  cx /= count;
  cy /= count;
  const size = Math.max(right - left, bottom - top) / 2;
  if (!size) return xy;
  // 按半径分桶，累计点数占比的平方根就是等密度圆盘中的半径占比。
  // 桶内插值并保留少量原始间距，避免把相邻资产排成同心圆。
  const steps = Math.ceil(Math.sqrt(count) / 3);
  const bins = new Uint32Array(steps + 1);
  const radii = new Float32Array(count);
  let max = 0;
  for (let i = 0; i < count; i++) {
    radii[i] = Math.hypot(xy[i * 2] - cx, xy[i * 2 + 1] - cy);
    max = Math.max(max, radii[i]);
  }
  for (const r of radii) bins[Math.ceil(r / max * steps)]++;
  for (let i = 1; i <= steps; i++) bins[i] += bins[i - 1];
  const points = new Float32Array(xy.length);
  for (let i = 0; i < count; i++) {
    const t = radii[i] / max * steps;
    const k = Math.min(steps - 1, Math.floor(t));
    const start = Math.sqrt(bins[k] / count);
    const end = Math.sqrt(bins[k + 1] / count);
    const distance = .95 * (start + (end - start) * (t - k)) + .05 * t / steps;
    const factor = radii[i] ? size * distance / radii[i] : 0;
    points[i * 2] = (xy[i * 2] - cx) * factor;
    points[i * 2 + 1] = (xy[i * 2 + 1] - cy) * factor;
  }
  softenRim(points, size);
  separate(points, size);
  return points;
}

// 边缘拥挤的扇区多分一些弧长，越靠近内部，越保留原来的角度。
function softenRim(points, radius) {
  const count = points.length / 2;
  const sectors = Math.ceil(Math.sqrt(count) * 4);
  const ring = new Float32Array(sectors + 1);
  let total = 0;
  for (let i = 0; i < count; i++) {
    const x = points[i * 2], y = points[i * 2 + 1];
    const distance = Math.hypot(x, y) / radius;
    if (distance < .80) continue;
    const arc = (Math.atan2(y, x) / (2 * Math.PI) + .5) * sectors;
    const weight = ((distance - .80) / .20) ** 3;
    ring[Math.min(sectors, Math.floor(arc) + 1)] += weight;
    total += weight;
  }
  if (!total) return;
  let sum = 0, mean = 0;
  for (let i = 0; i <= sectors; i++) {
    sum += ring[i];
    ring[i] = (sum / total - i / sectors) * 2 * Math.PI;
    mean += ring[i] / sectors;
  }
  for (let i = 0; i < count; i++) {
    const x = points[i * 2], y = points[i * 2 + 1];
    const r = Math.hypot(x, y);
    if (r < radius * .74) continue;
    const angle = Math.atan2(y, x);
    const t = (angle / (2 * Math.PI) + .5) * sectors;
    const k = Math.min(sectors - 1, Math.floor(t));
    const turn = ring[k] + (ring[k + 1] - ring[k]) * (t - k) - mean;
    const mix = Math.min(1, (r / radius - .74) / .25);
    const next = angle + .94 * mix * mix * (3 - 2 * mix) * turn;
    points[i * 2] = r * Math.cos(next);
    points[i * 2 + 1] = r * Math.sin(next);
  }
}

// 拉开过近的点。以平均间距作尺度，网格只检查相邻的九个格子。
export function separate(points, radius, gap = 1.14, passes = 3) {
  const count = points.length / 2;
  const spacing = radius * gap / Math.sqrt(count);
  const stride = Math.ceil(2 * radius / spacing) + 3;
  const first = new Int32Array(stride * stride);
  const next = new Int32Array(count);
  for (let pass = 0; pass < passes; pass++) {
    first.fill(-1);
    for (let i = 0; i < count; i++) {
      const x = points[i * 2], y = points[i * 2 + 1];
      const col = 1 + Math.floor((x + radius) / spacing);
      const row = 1 + Math.floor((y + radius) / spacing);
      const key = row * stride + col;
      for (let v = -1; v <= 1; v++) for (let u = -1; u <= 1; u++) {
        // 即使缓存中有大量重合坐标，每格的检查次数也有上限。
        let remaining = 12;
        for (let j = first[key + stride * v + u]; j >= 0 && remaining > 0; j = next[j], remaining--) {
          const dx = x - points[j * 2], dy = y - points[j * 2 + 1];
          const d2 = dx * dx + dy * dy;
          if (d2 > spacing * spacing || !d2) continue;
          const f = Math.min(.48, .37 * (spacing / Math.sqrt(d2) - 1));
          points[i * 2] += dx * f;
          points[i * 2 + 1] += dy * f;
          points[j * 2] -= dx * f;
          points[j * 2 + 1] -= dy * f;
        }
      }
      next[i] = first[key];
      first[key] = i;
    }
    for (let i = 0; i < points.length; i += 2) {
      const d = Math.hypot(points[i], points[i + 1]);
      if (d > radius) {
        points[i] *= radius / d;
        points[i + 1] *= radius / d;
      }
    }
  }
}
