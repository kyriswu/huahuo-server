import { sliceGraph } from './model.js';
import { computeLayout, linkStrength, overviewCenterStrength } from './layout-core.js';

export const naturalLayoutLimit = 2000;

// 小而密的概览容易被几条长边拉出尖角。只整理初次排布的外缘，保留各点的角度顺序。
function roundPerimeter(nodes) {
  const ordered = nodes.map(point => ({
    point,
    angle: Math.atan2(point.y, point.x),
    radius: Math.hypot(point.x, point.y),
  })).sort((a, b) => b.radius - a.radius);
  const count = Math.round(3 * Math.sqrt(nodes.length));
  const rim = ordered.slice(0, count).sort((a, b) => a.angle - b.angle);
  const spacing = 2 * Math.PI / count;
  const origin = rim.reduce((sum, node, i) => sum + node.angle - i * spacing, 0) / count;
  for (const [i, node] of rim.entries()) {
    const angle = node.angle * .25 + (origin + spacing * i) * .75;
    const radius = node.radius * .15 + ordered[0].radius * .85;
    node.point.x = radius * Math.cos(angle);
    node.point.y = radius * Math.sin(angle);
  }
}

// 用资产下标定位，切入局部视图时另建坐标，保留全图拖动后的布局。
export function createLayout(graph, focus = null, initialPositions = null, onPreview, { flat = false } = {}) {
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
      vx: 0, vy: 0, degree: 0,
    };
  }
  const nodes = ids.map(id => points[id]);
  for (const { a, b } of edges) {
    const p = points[a], q = points[b];
    p.degree++;
    q.degree++;
  }

  // 平面全景给独立资产不同的回拉范围，避免它们聚成一圈。
  // 复用初始布局的固定种子，Worker 和主线程接续拖动时参数一致。
  if (flat && !local) {
    for (const p of nodes) {
      p.degree = graph.degrees?.[p.id] ?? p.degree;
      p.limit = p.degree ? extent : extent * (.58 + .51 * random());
      p.pull = p.degree ? overviewCenterStrength(p.degree) : .039 + .016 * random();
      p.returnForce = p.degree ? .06 : .28;
    }
  }

  // 中心引力、边的拉力与点间排斥共同约束外形。松手只释放节点，不拉回初始位置。
  function step(energy, held = null) {
    for (const p of nodes) {
      const distance = Math.sqrt(p.x * p.x + p.y * p.y);
      const center = local ? .039 : p.pull ?? overviewCenterStrength(p.degree);
      const limit = p.limit ?? extent;
      const extra = !local && distance > limit ? (p.returnForce ?? .68) * (1 - limit / distance) : 0;
      p.vx -= p.x * (center + extra) * energy;
      p.vy -= p.y * (center + extra) * energy;
    }
    for (const { a, b, displayPriority } of edges) {
      const p = points[a], q = points[b];
      const dx = q.x + q.vx - p.x - p.vx, dy = q.y + q.vy - p.y - p.vy;
      const length = Math.max(.01, Math.sqrt(dx * dx + dy * dy));
      const d = Math.min(p.degree, q.degree);
      const stiffness = local ? 1 : (d > 3 ? .9 : .33) * linkStrength(displayPriority);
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
  } else if (!local && nodes.length <= naturalLayoutLimit) {
    // The original overview appearance is appropriate at this bounded size.
    for (let i = 0; i < 180; i++) {
      step(Math.pow(.001, i / 180));
      if (i === 29) onPreview?.(nodes);
    }
    if (!flat && nodes.length > 16 && nodes.length <= 100 && edges.length >= nodes.length) {
      roundPerimeter(nodes);
    }
  } else if (!local) {
    const ends=Uint32Array.from(edges.flatMap(({a,b})=>[a,b]));
    const {xy}=computeLayout(nodes.length,ends,null,null,Uint8Array.from(edges,e=>e.displayPriority));
    for(const p of nodes){p.x=xy[p.id*2];p.y=xy[p.id*2+1];}
  }
  return { nodes, points, edges, step, focus };
}

export function createOverviewLayout(graph, previous) {
  // 资产顺序和连线顺序都影响布局。
  const topology = JSON.stringify([
    graph.nodes.map(node => node.assetId),
    graph.edges.map(({ a, b, displayPriority }) => [a, b, displayPriority ?? 2]),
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
