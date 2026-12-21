import { clamp } from './sphere.js';

// 只选择标题，不修改参与绘制、命中和关联计算的资产。
// 先在中心附近找三个相互留白的点，再尝试从外侧补两个。保留上轮仍合适的标题。
export function localTitles(points, width, bottom, previous, opacity, tips) {
  const maxTitles = Math.min(width,bottom) < 290 ? 3 : 5;
  const inset = tips ? 12 : 44;
  const candidates = [];
  for (const p of points) {
    if (tips && !tips.has(p.id)) continue;
    if (p.view[2] <= .04 || p.x < inset || p.x > width-inset || p.y < 20 || p.y > bottom-23) continue;
    if (opacity(p.id) < (tips ? .3 : .6)) continue;
    const distance = Math.hypot((p.x-width/2)/width,(p.y-bottom/2)/bottom);
    const score = .24*p.degree/(p.degree+6) + (previous.includes(p.id) ? .12 : 0) - distance;
    candidates.push({p,score});
  }
  const chosen = [];
  while (chosen.length < maxTitles) {
    const padding = chosen.length < 3 ? 1 : 1.45;
    let best, rank = -Infinity;
    for (const {p,score} of candidates) {
      let gap = 2, horizontal = 1, vertical = 1;
      for (const other of chosen) {
        const dx = Math.abs(other.x-p.x), dy = Math.abs(other.y-p.y);
        gap = Math.min(gap,Math.hypot(dx/90,dy/65));
        horizontal = Math.min(horizontal,dx/90);
        vertical = Math.min(vertical,dy/85);
      }
      if (gap < padding) continue;
      // 标题横向占位较多，给散布在其他列的点更高优先级。
      const value = score + .16*gap + .25*horizontal + .06*vertical;
      if (value > rank) { best = p; rank = value; }
    }
    if (!best) break;
    chosen.push(best);
  }
  return chosen.map(p => p.id);
}

// 使用可见画布的边界，避开顶部渐隐区和底部资产面板。背面节点也可定位。
export function selectionGuide(point, width, bottom, centerY) {
  if (point.view[2] > 0 && point.x >= -4 && point.x <= width+4 &&
      point.y >= 4 && point.y <= bottom+4) return null;
  const x = width/2, y = Math.min(centerY,bottom/2);
  const dx = point.x-x, dy = point.y-centerY;
  const angle = Math.hypot(dx,dy) < .01 ? -Math.PI/2 : Math.atan2(dy,dx);
  const u = Math.cos(angle), v = Math.sin(angle);
  const t = Math.min((x-12)/Math.abs(u), (v < 0 ? y-12 : bottom-y-12)/Math.abs(v));
  return { x:x+u*t, y:y+v*t, angle };
}

export function endpointWeight(point, width, bottom) {
  const margin = Math.min(point.x,width-point.x,point.y,bottom-point.y);
  const t = clamp((margin+18)/28,0,1);
  return t*t*(3-2*t);
}

// 一条连续实线，两端柔光分别衰减。远端离开屏幕时只保留近端余光。
export function focusGradient(ctx, path, forward, grain, weight, tailPower) {
  const x = forward ? path[0] : path.at(-2), y = forward ? path[1] : path.at(-1);
  const tx = forward ? path.at(-2) : path[0], ty = forward ? path.at(-1) : path[1];
  const dx = tx-x, dy = ty-y;
  const span = Math.max(1,Math.hypot(dx,dy));
  const ramp = ctx.createLinearGradient(x,y,tx,ty);
  const first = Math.min(.27,4.2/span), last = 1-Math.min(.27,1.25/span);
  const phase = .7*Math.abs(dy)/span+.3*grain;
  const middle = .065+.205*phase+.285*Math.exp(-Math.max(0,span-28)/34);
  const length = span*(last-first);
  const steps = clamp(Math.ceil(length/6),12,48);
  const edge = Math.min(.095,1.35/length);
  ramp.addColorStop(first,'#ffe0b400');
  for (let k=0; k<=steps; k++) {
    const u = edge+(1-2*edge)*k/steps;
    const d = (u-edge)*length;
    const near = Math.exp(-d/(10+11*phase));
    const far = Math.exp(-(1-edge-u)*length/(34+13*phase));
    const light = 1-(1-near)*(1-far);
    const between = middle+(.98-middle)*light;
    const tail = tailPower*(.09+.62*Math.exp(-d/48)+.16*Math.exp(-d/140));
    const alpha = weight*between+(1-weight)*tail;
    const glow = weight*light+(1-weight)*near;
    const color = [237+18*glow,159+60*glow,86+83*glow].map(Math.round);
    ramp.addColorStop(first+(last-first)*u,`rgba(${color.join(',')},${alpha})`);
  }
  ramp.addColorStop(last,'#ffd5a200');
  return ramp;
}
