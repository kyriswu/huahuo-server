import { separate } from './overview-display.js';
import { baseRadius } from './regions.js';
import { adjacency } from './layout-core.js';
import { alignedFlatEnds } from './flat-detail.js';

const clamp = value => Math.min(1, Math.max(0, value));
const grain = id => (Math.imul((id + 13) ^ (id >>> 2), 0x9e3779b1) >>> 0) / 4294967296;
const turn = 2 * Math.PI;

// 同一份布局的平面投影。保留点的内外次序和角度次序，让边缘自然收拢。
function project(nodes, radius) {
  const count = nodes.length;
  const xy = new Float32Array(count * 2);
  if (count < 16) {
    // 个位数时给中心留一份真实资产，外围半径错开，避免排成钟面。
    const center = nodes.reduce((best,p) => !best || p.degree > best.degree ? p : best, null);
    let k = 0;
    for (const p of nodes) {
      if (p === center) continue;
      const angle = turn * (++k - .62) / (count - 1) - .44 + .12 * (grain(p.id + 53) - .5);
      const r = radius * (.64 + .36 * grain(p.id));
      xy[p.id*2] = Math.cos(angle)*r;
      xy[p.id*2+1] = Math.sin(angle)*r;
    }
    return xy;
  }
  const cx = nodes.reduce((s,p) => s+p.x,0)/count;
  const cy = nodes.reduce((s,p) => s+p.y,0)/count;
  const order = nodes.map(({id,x,y}) => ({
    id, r:Math.hypot(x-cx,y-cy), angle:Math.atan2(y-cy,x-cx),
  })).sort((a,b) => a.r-b.r);
  const collapsed = order.at(-1).r === 0;
  const max = order.at(-1).r || 1;
  for (let i=0; i<count; i++) {
    const p = order[i];
    if (collapsed) p.angle = turn*grain(p.id);
    // 独立资产没有边长约束。外缘的独立点略向内分散，避免形成一条密集的圆环。
    const spread = nodes[p.id].degree ? 1 : .78+.22*grain(p.id+421);
    p.r = radius * (.89 * Math.sqrt((i+.46)/count) + .11 * p.r/max)*spread;
  }
  order.sort((a,b) => a.angle-b.angle);
  const start = order.reduce((s,p,i) => s+p.angle-turn*i/count,0)/count;
  const weight = count <= 500 ? .72 : .47;
  for (let i=0; i<count; i++) {
    const { id,r,angle } = order[i];
    const a = angle + weight * (start + turn*i/count - angle);
    xy[id*2] = Math.cos(a)*r;
    xy[id*2+1] = Math.sin(a)*r;
  }
  separate(xy,radius,count < 300 ? 1.28 : count < 1200 ? 1.12 : .98,count <= 500 ? 12 : 5);
  return xy;
}

// 点径、灰度随局部疏密而变。只在布局完成时计算，缩放只需在两层间插值。
function tones(nodes, radius, average, levels) {
  const count = nodes.length;
  const crowd = clamp(Math.log(count/80)/Math.log(3000/80));
  const dense = clamp(Math.log(count/3000)/Math.log(10000/3000));
  const sparse = clamp((210-count)/205);
  const rank = new Float32Array(count);
  for (const p of nodes) {
    const x = p.x*174/radius, y = p.y*174/radius;
    const wave = Math.sin(x*.038+y*.032+.89*Math.sin(.04*x-.03*y)+.8);
    const shade = Math.cos(x*.061-y*.027+.82*Math.cos(.027*x+.057*y));
    const field = .5+.29*wave+.21*shade;
    const band = .44+.77*field;
    const g = grain(p.id), extra = grain(p.id*307+349);
    const hub = p.degree/(Math.max(5,average*1.2)+p.degree);
    const level = .23+.69*extra+.24*field;
    const light = p.degree ? .62+.31*g+.18*hub : .45+.33*g;
    rank[p.id] = hub*1.66+.19*g+.021*Math.min(12,levels?.[p.id] ?? 0)+.32*field;
    p.base = (.53+.38*extra+.15*g)*(1-.2*dense)*(1.02+.16*crowd);
    p.size = (.66+.25*baseRadius(p.degree)+.31*extra+.57*sparse)*(1-.22*crowd)*(.86+.32*band);
    p.dim = clamp((.24+.32*g)*(1-.35*dense)*(.09+.96*band)*(.12+.96*level));
    p.bright = clamp(light*(.39+.62*level)*(.26+.79*band)+.092);
  }
  // 邻近的点中只有一个进入全景的亮层，缩放时其余点渐显，不再重排或重新选点。
  const gap = (9+4.7*crowd+1.5*dense)*radius/174;
  const stride = Math.ceil(radius*2/gap)+3;
  const grid = [];
  const order = nodes.slice().sort((p,q) => rank[q.id]-rank[p.id]);
  for (const p of order) {
    const key = (1+Math.floor((p.y+radius)/gap))*stride + 1+Math.floor((p.x+radius)/gap);
    p.lead = true;
    for (let y=-1; y<=1 && p.lead; y++) for (let x=-1; x<=1; x++) {
      const q = grid[key+y*stride+x];
      if (q && (q.x-p.x)**2+(q.y-p.y)**2 < gap*gap) p.lead = false;
    }
    if (p.lead) grid[key] = p;
  }
}

function cross(p,q,r) {
  return (q.x-p.x)*(r.y-p.y)-(q.y-p.y)*(r.x-p.x);
}

function overviewLimit(count) {
  return count < 16 ? Math.max(1,count-1) : Math.min(50,Math.floor(1.55*Math.sqrt(count)));
}

function rankLinks(nodes, ends) {
  const small = nodes.length < 16;
  const ranked = [];
  for (let i=0; i<ends.length; i+=2) {
    const a = ends[i], b = ends[i+1];
    const p = nodes[a], q = nodes[b];
    const length = Math.hypot(p.x-q.x,p.y-q.y);
    const weight = small ? 1 : 1 + .42 * Math.log2(1 + Math.max(p.degree,q.degree)) + .85*(p.lead+q.lead);
    ranked.push({ a,b, length, score:length/weight });
  }
  return ranked.sort((a,b) => a.score - b.score);
}

function detailLayers(later,limit,include = () => true) {
  const layers = [];
  const span = Math.log1p(later.length/limit);
  for (const [i,{a,b}] of later.entries()) {
    if (!include(a,b)) continue;
    const start = Math.floor(20*Math.log1p(i/limit)/span)/8;
    if (layers.at(-1)?.start !== start) layers.push({start,edges:[]});
    layers.at(-1).edges.push({a,b});
  }
  return layers;
}

// 首屏选短线，避免交叉或扎堆。多余的线仍放回原有的渐进缩放层。
function linkLayers(nodes, ends, radius) {
  const count = nodes.length;
  const small = count < 16;
  const limit = overviewLimit(count);
  const ranked = rankLinks(nodes,ends);
  const maxLength = radius * (small ? 2 : count < 125 ? .66 : count < 500 ? .48 : .32);
  const overview = [], later = [];
  const used = new Uint8Array(count);
  const groups = small ? nodes.map(p => p.id) : null;
  function admit({a,b,length}) {
    if (overview.length >= limit || length > maxLength) return false;
    if (small) {
      if (groups[a] === groups[b]) return false;
      const prev = groups[b];
      for (let i=0; i<count; i++) if (groups[i] === prev) groups[i] = groups[a];
      return true;
    }
    if (used[a] >= 2 || used[b] >= 2 || length < .04*radius) return false;
    const p = nodes[a], q = nodes[b];
    for (const other of overview) {
      if (other.a===a || other.b===a || other.a===b || other.b===b) continue;
      const u = nodes[other.a], v = nodes[other.b];
      if ((p.x+q.x-u.x-v.x)**2+(p.y+q.y-u.y-v.y)**2 < (.28*radius)**2) return false;
      if (cross(p,q,u)*cross(p,q,v)<0 && cross(u,v,p)*cross(u,v,q)<0) return false;
    }
    return true;
  }
  for (const pair of ranked) {
    const {a,b} = pair;
    if (admit(pair)) {
      overview.push({a,b});
      used[a]++;
      used[b]++;
    } else later.push({a,b});
  }
  for (const p of nodes) if (used[p.id]) {
    p.base = Math.max(p.base,count < 500 ? 1.26 : 1);
    p.dim = Math.max(p.dim,.91);
    p.bright = Math.max(p.bright,.91);
  }
  return [{start:-Infinity,edges:overview},...detailLayers(later,limit)];
}

export function flatOverview({ xy, offsets, degrees, ends, totalEdges, levels }) {
  const count = xy.length/2;
  const radius = 49*Math.sqrt(Math.max(1,count));
  const nodes = Array.from({length:count}, (_,id) => ({
    id, x:xy[id*2], y:xy[id*2+1], degree:degrees?.[id] ?? offsets[id+1]-offsets[id],
  }));
  const points = project(nodes,radius);
  for (const p of nodes) {
    p.x = points[p.id*2];
    p.y = points[p.id*2+1];
  }
  tones(nodes,radius,(2*totalEdges || ends.length)/Math.max(1,count),levels);
  return {nodes, radius, layers:linkLayers(nodes,ends,radius)};
}

// 已有点位与显示层原样保留。完整邻接只补入原先未取得的真实边。
export function flatRelations({ topology, full, xy, leaders, overview }) {
  const ends = alignedFlatEnds(topology,full);
  if (!ends) return null;
  const count = topology.ids.length;
  const nodes = Array.from({length:count},(_,id)=>({
    x:xy[id*2], y:xy[id*2+1], degree:topology.degrees[id], lead:leaders[id],
  }));
  const key = (a,b) => Math.min(a,b)*count+Math.max(a,b);
  const known = new Set();
  for (let i=0; i<topology.ends.length; i+=2) known.add(key(topology.ends[i],topology.ends[i+1]));
  const first = new Set(overview.map(({a,b})=>key(a,b)));
  const later = rankLinks(nodes,ends).filter(({a,b})=>!first.has(key(a,b)));
  const layers = detailLayers(later,overviewLimit(count),(a,b)=>!known.has(key(a,b)));
  const added = Uint8Array.from({length:ends.length/2},(_,i)=>!known.has(key(ends[i*2],ends[i*2+1])));
  return {ends,detail:adjacency(count,ends),layers,added};
}
