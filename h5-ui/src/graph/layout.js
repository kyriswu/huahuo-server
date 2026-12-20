import { sliceGraph } from './model.js';
import { computeLayout } from './layout-core.js';

// 用资产下标定位，切入局部视图时另建坐标，保留全图拖动后的布局。
export function createLayout(graph, focus = null, initialPositions = null) {
  const { ids, edges } = sliceGraph(graph, focus);
  const extent = 49 * Math.sqrt(ids.length);
  const local = focus !== null;
  const spacing = Math.max(158, (ids.length - 1) * 13);
  const points = [];
  let seed = 35;
  function random() {
    seed = (1664525 * seed + 1013904223) >>> 0;
    return seed / 4294967296;
  }

  for (const [rank, id] of ids.entries()) {
    const phase = (rank - 1) / Math.max(1, ids.length - 1);
    const angle = local ? 2 * Math.PI * phase - Math.PI / 2 : 2 * Math.PI * random();
    // 较多直接邻居交错放到内外两圈，给点下方的标题留出空隙。
    const ring = ids.length > 10 && rank % 2 === 0 ? .67 : 1;
    const radius = local ? (rank ? spacing * ring : 0) : extent * Math.sqrt(random());
    points[id] = {
      id, rank, x: radius * Math.cos(angle), y: radius * Math.sin(angle),
      vx: 0, vy: 0, degree: 0, origin: null,
    };
  }
  const nodes = ids.map(id => points[id]);
  for (const { a, b } of edges) {
    const p = points[a], q = points[b];
    p.degree++;
    q.degree++;
    const [first, last] = p.rank < q.rank ? [p, q] : [q, p];
    last.origin ??= first;
  }

  // 中心引力、边的拉力与点间排斥共同约束外形。松手只释放节点，不拉回初始位置。
  function step(energy, held = null) {
    for (const p of nodes) {
      const distance = Math.sqrt(p.x * p.x + p.y * p.y);
      const center = local ? .039 : .036 + .008 * Math.max(0, p.degree - 3);
      const extra = !local && distance > extent ? .68 * (1 - extent / distance) : 0;
      p.vx -= p.x * (center + extra) * energy;
      p.vy -= p.y * (center + extra) * energy;
    }
    for (const { a, b } of edges) {
      const p = points[a], q = points[b];
      const dx = q.x + q.vx - p.x - p.vx, dy = q.y + q.vy - p.y - p.vy;
      const length = Math.max(.01, Math.sqrt(dx * dx + dy * dy));
      const d = Math.min(p.degree, q.degree);
      const stiffness = local ? 1 : d > 3 ? .9 : .33;
      const force = stiffness * energy * (length - (local ? spacing : 225)) / (length * d);
      const share = q.degree / (p.degree + q.degree);
      p.vx += dx * force * share;
      p.vy += dy * force * share;
      q.vx -= dx * force * (1 - share);
      q.vy -= dy * force * (1 - share);
    }
    for (let i = 0; i < nodes.length; i++) {
      const a = nodes[i];
      for (let j = i + 1; j < nodes.length; j++) {
        const b = nodes[j];
        const dx = b.x - a.x || .001, dy = b.y - a.y;
        const d2 = dx * dx + dy * dy;
        let f = 190 * energy / d2;
        if (d2 < 62 * 62) {
          const gap = Math.sqrt(d2);
          f = (190 * energy / Math.max(30, gap) + .22 * (62 - gap)) / gap;
        }
        a.vx -= dx * f;
        a.vy -= dy * f;
        b.vx += dx * f;
        b.vy += dy * f;
      }
    }
    for (const p of nodes) {
      if (p === held) {
        p.vx = p.vy = 0;
      } else {
        p.x += (p.vx *= .62);
        p.y += (p.vy *= .62);
      }
    }
  }
  if (!local && initialPositions) {
    for (const p of nodes) {
      [p.x, p.y, p.vx, p.vy] = initialPositions[p.rank];
    }
  } else if (!local) {
    const ends=Uint32Array.from(edges.flatMap(({a,b})=>[a,b]));
    const {xy}=computeLayout(nodes.length,ends);
    for(const p of nodes){p.x=xy[p.id*2];p.y=xy[p.id*2+1];}
  }
  return { nodes, points, edges, step, focus };
}

export function createOverviewLayout(graph, previous) {
  // 资产顺序和连线顺序都影响布局，同时也决定生长动画的顺序。
  const topology = JSON.stringify([
    graph.nodes.map(node => node.assetId),
    graph.edges.map(({ a, b }) => [a, b]),
  ]);
  const positions = previous?.positions;
  const reusable = previous?.topology === topology &&
    Array.isArray(positions) && positions.length === graph.nodes.length &&
    graph.nodes.every((_, index) => {
      const point = positions[index];
      return Array.isArray(point) && point.length === 4 && [...point].every(Number.isFinite);
    });
  const layout = createLayout(graph, null, reusable ? positions : null);
  // 记录初始布局的副本，避免拖动节点污染下次数据刷新的布局。
  const snapshot = { topology, positions: layout.nodes.map(({ x, y, vx, vy }) => [x, y, vx, vy]) };
  return { layout, snapshot };
}

export function radius(degree, zoom) {
  return .6 + (1.3 + 24 * degree / (degree + 21)) * Math.sqrt(zoom);
}

// Pick a few titles across the timeline once, so labels arrive with their
// own nodes and never require per-frame searches or a list of every title.
export function playbackTitles(ids, count, degree, width) {
  const slots = Math.min(8, Math.max(3, Math.floor(width / 90)));
  const selected = new Array(slots);
  for (const id of ids) {
    const slot = Math.floor(id * slots / count);
    const current = selected[slot];
    if (current === undefined || degree(id) > degree(current)) selected[slot] = id;
  }
  return new Set(selected.filter(id => id !== undefined));
}

export function playbackLabelAlpha(elapsed, span, start) {
  const progress = Math.min(1, Math.max(0, (elapsed - start) / 400));
  const remaining = Math.min(1, Math.max(0, (span + 400 - elapsed) / 400));
  return progress * remaining;
}

// 在回放中只统计已出现的线。局部图始终先出现焦点。
export function growthFrame(layout, elapsed) {
  const { nodes, points, edges } = layout;
  const span = Math.min(9000, (nodes.length - 1) * 180);
  const interval = span / Math.max(1, nodes.length - 1);
  let count = 0, links = 0;
  for (const p of nodes) {
    p.alpha = 1 - (1 - Math.min(1, Math.max(0, (elapsed - interval * p.rank) / 400))) ** 3;
    p.visibleDegree = 0;
    if (p.alpha > 0) count++;
  }
  for (const { a, b } of edges) {
    if (!points[a].alpha || !points[b].alpha) continue;
    points[a].visibleDegree++;
    points[b].visibleDegree++;
    links++;
  }
  return { count, links, done: elapsed >= span + 400 };
}
