import { clamp } from './sphere.js';

// 屏幕容不下时允许少显示，缩放只改变标题预算，不改变图谱或命中范围。
export function titleLimit(scale,width,bottom) {
  const desired = scale < .78 ? 0 : scale < 1.4 ? 2 : scale < 2.1 ? 3 :
    scale < 2.9 ? 4 : scale < 4 ? 5 : scale < 5.5 ? 6 : scale < 7.8 ? 7 : 8;
  return Math.min(desired,Math.min(width,bottom)<290 ? 3 : width<350 ? 6 : 8);
}

// 优先保留已有标题。首次入场选择最近创建的资产，再给正面另一处留白。
export function localTitles(points, width, bottom, previous, opacity, selected=null, scale=3, latest) {
  // 选中态只有主资产，独立于缩放预算和关联点的可见性。
  if (selected!==null) return [selected];
  const limit = titleLimit(scale,width,bottom);
  if (!limit) return [];
  const inset = Math.min(44,width*.12);
  const candidates = [];
  for (const p of points) {
    if (p.view[2] <= .06 || p.x < inset || p.x > width-inset || p.y < 20 || p.y > bottom-23) continue;
    if (p.id!==latest && opacity(p.id)<.45) continue;
    const distance = Math.hypot((p.x-width/2)/width,(p.y-bottom/2)/bottom);
    const index = previous.indexOf(p.id);
    const keep = index>=0 ? 12-index : !previous.length && p.id===latest ? 4 : 0;
    const score = keep + .28*p.degree/(p.degree+6) + .1*p.view[2] - distance;
    candidates.push({p,score});
  }
  const chosen = [];
  while (chosen.length < limit) {
    let best, rank = -Infinity;
    for (const {p,score} of candidates) {
      let gap = 2, horizontal = 1, vertical = 1;
      for (const other of chosen) {
        const dx = Math.abs(other.x-p.x), dy = Math.abs(other.y-p.y);
        gap = Math.min(gap,Math.hypot(dx/105,dy/60));
        horizontal = Math.min(horizontal,dx/95);
        vertical = Math.min(vertical,dy/85);
      }
      if (gap < 1) continue;
      const value = score + .19*gap + .23*horizontal + .12*vertical;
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
  const start = forward ? 0 : path.length-2, end = forward ? path.length-2 : 0;
  const x = path[start], y = path[start+1], tx = path[end], ty = path[end+1];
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
