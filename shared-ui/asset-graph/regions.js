// Each parent cell promotes one of its real assets. A winner keeps its own
// coordinates and stays visible as the children fade in around it.
const finest = 4;
const coarsest = 20;
const key = (column, row) => column + ',' + row;

export function detailLevels(xy, offsets) {
  const count = xy.length / 2;
  const levels = new Uint8Array(count);
  const degree = id => offsets[id + 1] - offsets[id];
  // Stable tie-breaks avoid stripes when many assets have the same degree.
  const tie = id => Math.imul(id, 0x9e3779b1) >>> 0;
  const candidates = new Uint32Array(count);
  let left = Infinity, right = -Infinity;
  for (let id = 0; id < count; id++) {
    candidates[id] = id;
    left = Math.min(left, xy[id * 2]);
    right = Math.max(right, xy[id * 2]);
  }
  let remaining = count;
  for (let level = finest; level < coarsest && remaining > 1; level++) {
    const size = 2 ** level;
    const stride = Math.floor((right - left) / size) + 2;
    const winners = new Map();
    for (let i = 0; i < remaining; i++) {
      const id = candidates[i];
      const cell = Math.floor(xy[id * 2] / size) + stride * Math.floor(xy[id * 2 + 1] / size);
      const previous = winners.get(cell);
      if (previous === undefined) {
        winners.set(cell, id);
      } else if (degree(id) > degree(previous) ||
                 (degree(id) === degree(previous) && tie(id) < tie(previous))) {
        levels[previous] = level;
        winners.set(cell, id);
      } else {
        levels[id] = level;
      }
    }
    remaining = 0;
    for (const id of winners.values()) candidates[remaining++] = id;
  }
  for (let i = 0; i < remaining; i++) levels[candidates[i]] = coarsest;
  return levels;
}

// At overview scales, reveal one real neighbor alongside a representative.
// Read the original levels throughout so a promoted neighbor cannot start a chain.
export function includeNeighbors({ xy, offsets, links, levels }, ends, priorities) {
  const original = levels.slice();
  for (let id = 0; id < original.length; id++) {
    const level = original[id];
    if (level < 9) continue;
    const span = 2 ** level;
    let best = -1, bestGap = Infinity, direct = false;
    for (let i = offsets[id]; i < offsets[id + 1]; i++) {
      const edge = links[i], a = ends[2 * edge], b = ends[2 * edge + 1];
      const neighbor = a === id ? b : a;
      const dx = xy[id * 2] - xy[neighbor * 2], dy = xy[id * 2 + 1] - xy[neighbor * 2 + 1];
      const distance = Math.sqrt(dx * dx + dy * dy);
      if (distance > span * 1.5) continue;
      const isDirect = priorities[edge] !== 1;
      const gap = Math.abs(distance - span * .65);
      if ((isDirect && !direct) || (isDirect === direct && gap < bestGap)) {
        best = neighbor;
        bestGap = gap;
        direct = isDirect;
      }
    }
    if (best >= 0) levels[best] = Math.max(levels[best], level);
  }
}

export function baseRadius(degree) {
  return 1.25 + 4 * degree / (degree + 6);
}

// One entry per asset, grouped by reveal level and world coordinates. Panning
// never changes a cell's winner. A sparse graph gets a smaller spacing budget.
export function createRegionIndex(xy, levels) {
  const layers = Array.from({ length: coarsest + 1 }, () => new Map());
  function address(id) {
    const size = 8 * 2 ** levels[id];
    return key(Math.floor(xy[id * 2] / size), Math.floor(xy[id * 2 + 1] / size));
  }
  function add(id, cell) {
    const level = levels[id];
    let bucket = layers[level].get(cell);
    if (!bucket) {
      bucket = [];
      layers[level].set(cell, bucket);
    }
    bucket.push(id);
  }
  for (let id = 0; id < levels.length; id++) add(id, address(id));

  function move(id, dx, dy) {
    const old = address(id);
    xy[id * 2] += dx;
    xy[id * 2 + 1] += dy;
    const cell = address(id);
    if (old === cell) return;
    const layer = layers[levels[id]];
    const bucket = layer.get(old);
    bucket.splice(bucket.indexOf(id), 1);
    if (!bucket.length) layer.delete(old);
    add(id, cell);
  }

  function query(bounds, minLevel, hidden, maxLevel = coarsest) {
    const ids = [];
    for (let level = maxLevel; level >= minLevel; level--) {
      const layer = layers[level];
      if (!layer.size) continue;
      const size = 8 * 2 ** level;
      const right = Math.floor(bounds.right / size), bottom = Math.floor(bounds.bottom / size);
      for (let x = Math.floor(bounds.left / size); x <= right; x++) {
        for (let y = Math.floor(bounds.top / size); y <= bottom; y++) {
          const bucket = layer.get(key(x, y));
          if (!bucket) continue;
          for (const id of bucket) {
            const px = xy[id * 2], py = xy[id * 2 + 1];
            if (px >= bounds.left && px <= bounds.right && py >= bounds.top && py <= bounds.bottom &&
                !hidden.has(id)) ids.push(id);
          }
        }
      }
    }
    return ids;
  }
  return { query, move };
}

export function detailZoom(count, width, height, scale) {
  // Fine overview dots can sit closer together. Spread out the interactive
  // points as labels and individual links become readable.
  const spacing = Math.max(9, Math.min(32, 13 + 140 * scale, 180 * Math.sqrt(count) / Math.min(width, height)));
  return scale / spacing;
}

// Sample real edges only when the padded viewport changes. Cover a range of
// neighborhoods before adding more lines to already connected hubs.
export function regionEdges(ids, { ends, priorities }, { offsets, links, levels, xy },
                            level, area, selected, focusLimit = 20) {
  const visible = new Set(ids), seen = new Set();
  const focus = [], focusDeep = [], direct = [], deep = [];
  const crowding = Math.max(1, ids.length * 320 / area);
  const capacity = Math.min(1, 2 ** (8.5 - level) / Math.sqrt(crowding));
  // Reserve space for titles in close-up views.
  const areaPerEdge = level <= 6 ? 2200 : 800;
  const budget = Math.max(1, Math.min(6000, Math.round(area / areaPerEdge * capacity)));
  for (const id of ids) {
    // A hub is also reached through its visible neighbors.
    const stop = Math.min(offsets[id] + 32, offsets[id + 1]);
    for (let i = offsets[id]; i < stop; i++) {
      const e = links[i], a = ends[e*2], b = ends[e*2+1];
      if (seen.has(e) || !visible.has(a === id ? b : a)) continue;
      seen.add(e);
      if (a === selected || b === selected) (priorities[e] === 1 ? focusDeep : focus).push(e);
      else if (priorities[e] !== 1) {
        if (direct.length < 6000) direct.push(e);
      } else if (level <= 7 && deep.length < 6000) deep.push(e);
    }
  }
  const result = focusDeep.slice(0,2);
  result.unshift(...focus.slice(0,focusLimit-result.length));
  const used = new Map();
  const perNode = priorities.length <= 200 ? Infinity : level >= 10 ? 2 : level >= 7 ? 4 : 12;
  for (const group of [direct, deep]) {
    if (result.length >= budget) break;
    if (group.length > budget) {
      // Prefer endpoints that are already prominent and shorter local spans.
      const score = new Map();
      for (const e of group) {
        const a = ends[e*2], b = ends[e*2+1];
        const distance = Math.abs(xy[a*2]-xy[b*2]) + Math.abs(xy[a*2+1]-xy[b*2+1]);
        const rank = Math.min(levels[a],levels[b],level+2) - level;
        const hub = Math.max(offsets[a+1]-offsets[a], offsets[b+1]-offsets[b]);
        score.set(e, distance / (1 + rank + Math.min(4, hub / 6)));
      }
      group.sort((a,b) => score.get(a) - score.get(b) || a - b);
    }
    for (const e of group) {
      if (result.length >= budget) return result;
      const a = ends[e*2], b = ends[e*2+1];
      const left = used.get(a) ?? 0, right = used.get(b) ?? 0;
      if (left >= perNode || right >= perNode) continue;
      used.set(a,left+1);
      used.set(b,right+1);
      result.push(e);
    }
  }
  return result;
}

export function firstLevel(zoom) {
  return Math.max(finest, Math.min(coarsest, Math.ceil(-Math.log2(zoom))));
}

// Match the shader's fade for picking and labels.
export function visibility(level, zoom) {
  const amount = Math.min(1, Math.max(0, (2 ** level * zoom - 1) / .65));
  return amount * amount * (3 - 2 * amount);
}
