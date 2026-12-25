import { forceCollide, forceLink, forceManyBody, forceSimulation, forceX, forceY } from 'd3-force';

// CSR adjacency supports both layout and viewport/hit queries without object-per-edge arrays.
export function adjacency(count, ends) {
  const offsets=new Uint32Array(count+1), links=new Uint32Array(ends.length);
  for (const id of ends) offsets[id+1]++;
  for (let i=1;i<offsets.length;i++) offsets[i]+=offsets[i-1];
  const cursor=offsets.slice(0,count);
  for (let i=0;i<ends.length;i+=2) {
    links[cursor[ends[i]]++]=i/2;
    links[cursor[ends[i+1]]++]=i/2;
  }
  return {offsets,links};
}

// At full energy, one centering impulse can cover at most the distance to the origin.
export function overviewCenterStrength(degree) {
  return Math.min(1, .036 + .008 * Math.max(0, degree - 3));
}

// A deep-only link can bridge unrelated groups. Let it pull less on their positions.
export const linkStrength = priority => priority === 1 ? .45 : 1;

// Small additions only need a free spot near their neighbors. Never run a
// full force simulation with thousands of stationary nodes for a few new ones.
function placeAdditions(nodes, offsets, links, ends, priorities, random) {
  const cells = new Set();
  const cell = (x,y) => Math.floor(x / 62) + ',' + Math.floor(y / 62);
  for (const node of nodes) if (node.fx !== undefined) cells.add(cell(node.x,node.y));
  for (const node of nodes) {
    if (node.fx !== undefined) continue;
    let x = 0, y = 0, weight = 0;
    for (let j = offsets[node.id]; j < offsets[node.id + 1]; j++) {
      const e = links[j], a = ends[e*2], b = ends[e*2+1];
      const other = nodes[a === node.id ? b : a];
      if (other.fx === undefined) continue;
      const w = linkStrength(priorities?.[e]);
      x += w * other.x;
      y += w * other.y;
      weight += w;
    }
    const cx = weight ? x / weight : node.x, cy = weight ? y / weight : node.y;
    const angle = random() * 2 * Math.PI;
    for (let attempt = 0; attempt < 16; attempt++) {
      const radius = 84 * Math.sqrt(attempt + 1);
      node.x = cx + Math.cos(angle + attempt * 2.4) * radius;
      node.y = cy + Math.sin(angle + attempt * 2.4) * radius;
      if (!cells.has(cell(node.x,node.y))) break;
    }
    cells.add(cell(node.x,node.y));
    node.fx = node.x;
    node.fy = node.y;
  }
}

// A static force-directed layout for the larger graphs. Spatial approximation
// is performed by d3-force, while the renderer independently handles detail.
export function computeLayout(count, ends, seed, publish, priorities) {
  const { offsets, links } = adjacency(count, ends);
  const extent = 49 * Math.sqrt(count);
  let randomState = 35;
  function random() {
    randomState = (1664525 * randomState + 1013904223) >>> 0;
    return randomState / 4294967296;
  }

  let anchored = 0;
  const nodes = Array.from({ length: count }, (_, id) => {
    const angle = random() * 2 * Math.PI;
    const radius = extent * Math.sqrt(random());
    const node = {
      id,
      degree: offsets[id + 1] - offsets[id],
      x: Math.cos(angle) * radius,
      y: Math.sin(angle) * radius,
    };
    if (seed && Number.isFinite(seed[id * 2]) && Number.isFinite(seed[id * 2 + 1])) {
      node.fx = node.x = seed[id * 2];
      node.fy = node.y = seed[id * 2 + 1];
      anchored++;
    }
    return node;
  });

  function positions() {
    const xy = new Float32Array(count * 2);
    for (const node of nodes) {
      xy[node.id * 2] = node.x;
      xy[node.id * 2 + 1] = node.y;
    }
    return xy;
  }
  if (anchored && anchored < count && count - anchored <= Math.max(3, count * .1)) {
    placeAdditions(nodes, offsets, links, ends, priorities, random);
    return { xy: positions(), offsets, links };
  }
  if (anchored === count || ends.length === 0) return { xy: positions(), offsets, links };

  const edges = [];
  for (let i = 0; i < ends.length; i += 2) {
    edges.push({ source: ends[i], target: ends[i + 1] });
  }
  const iterations = count <= 10_000 ? 100 : 32;
  const centerStrength = node => overviewCenterStrength(node.degree);
  const simulation = forceSimulation(nodes).stop()
    .alphaDecay(1 - Math.pow(.001, 1 / iterations))
    .velocityDecay(.38)
    .force('x', forceX(0).strength(centerStrength))
    .force('y', forceY(0).strength(centerStrength))
    .force('charge', forceManyBody().strength(-190).distanceMin(30))
    .force('collision', forceCollide(31).strength(.7))
    .force('link', forceLink(edges).distance(225).strength((link, index) => {
      const degree = Math.min(link.source.degree, link.target.degree);
      return linkStrength(priorities?.[index]) * (degree > 3 ? .9 : .33) / Math.max(1, degree);
    }));

  if (publish) {
    // A large cold start should yield the preview early, while the local
    // graph is still usable. Keep the final number of ticks unchanged.
    const first = count > 10_000 ? 4 : 12;
    simulation.tick(first);
    publish(positions(), offsets, links);
    simulation.tick(iterations - first);
  } else {
    simulation.tick(iterations);
  }
  return { xy: positions(), offsets, links };
}
