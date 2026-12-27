import { overviewCenterStrength } from './layout-core.js';

// 大图沿用原平面图的弹簧、排斥和阻尼，只唤醒拖动附近的点。
// 快照中的边长差别很大。扣掉拖动前的静态拉力，避免首次触摸把全图拉乱。
export function createDragStep(source, nodes, { offsets, links }, ends) {
  const maxLocalLinks = 2048;
  const moving = new Map();
  const springs = [];
  function wake(node) {
    let body = moving.get(node);
    if (!body) {
      body = { node, x:node.x, y:node.y, vx:0, vy:0, pull:overviewCenterStrength(node.degree), connected:false };
      moving.set(node, body);
    }
    return body;
  }

  // 先收齐直接邻居，再让拉力传到它们的相邻节点。大枢纽也保留全部直接关系。
  const root = wake(source);
  function connect(p) {
    const { id, degree } = p.node;
    for (let j = offsets[id]; j < offsets[id+1]; j++) {
      const i = links[j] * 2;
      const other = nodes[ends[i] === id ? ends[i+1] : ends[i]];
      if (moving.get(other)?.connected) continue;
      const q = wake(other);
      const d = Math.max(1, Math.min(degree, other.degree));
      const dx = q.x - p.x, dy = q.y - p.y;
      const length = Math.hypot(dx, dy);
      // 保留原图 225 的自然边长。长边只释放一部分张力，短边不预先压缩。
      const tension = .55 * Math.max(0, length - 225);
      const preload = length ? tension / length : 0;
      const strength = (d > 3 ? .9 : .33) / d;
      // 主点松手后有惯性，第二层受力更轻。
      const mass = degree + (p === root ? .6 * d : 0);
      springs.push({
        p, q, rest:length - tension, baseX:dx * preload, baseY:dy * preload,
        strength:p === root ? strength : .2 * strength, share:other.degree / (mass + other.degree),
      });
    }
    p.connected = true;
  }
  connect(root);
  if (springs.length < maxLocalLinks) {
    for (const p of Array.from(moving.values())) {
      const id = p.node.id;
      if (p !== root && offsets[id+1] - offsets[id] <= maxLocalLinks - springs.length) connect(p);
    }
  }

  return function step(energy, held) {
    for (const p of moving.values()) {
      p.vx -= (p.node.x - p.x) * p.pull * energy;
      p.vy -= (p.node.y - p.y) * p.pull * energy;
    }
    for (const { p, q, rest, strength, share, baseX, baseY } of springs) {
      const dx = q.node.x + q.vx - p.node.x - p.vx, dy = q.node.y + q.vy - p.node.y - p.vy;
      const distance = Math.max(.01, Math.sqrt(dx*dx + dy*dy));
      const extension = (distance - rest) / distance;
      const fx = (dx * extension - baseX) * strength * energy;
      const fy = (dy * extension - baseY) * strength * energy;
      p.vx += fx * share;
      p.vy += fy * share;
      q.vx -= fx * (1 - share);
      q.vy -= fy * (1 - share);
    }
    // 拖过其他点时把它们轻轻推开。只检查主点，避免万点间两两计算。
    for (const node of nodes) {
      if (node === source) continue;
      const dy = node.y - source.y;
      const dx = node.x - source.x || (dy ? 0 : .001);
      const d2 = dx*dx + dy*dy;
      if (d2 >= 62*62) continue;
      const gap = Math.sqrt(d2);
      const force = (190 * energy / Math.max(30, gap) + .22 * (62-gap)) / gap;
      const other = wake(node);
      root.vx -= dx * force;
      root.vy -= dy * force;
      other.vx += dx * force;
      other.vy += dy * force;
    }
    for (const p of moving.values()) {
      if (p.node === held) {
        p.vx = p.vy = 0;
      } else {
        p.node.x += (p.vx *= .62);
        p.node.y += (p.vy *= .62);
      }
    }
  };
}
