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

  function query(bounds, minLevel, hidden) {
    const ids = [];
    for (let level = coarsest; level >= minLevel; level--) {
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
  const spacing = Math.max(9, Math.min(32, 180 * Math.sqrt(count) / Math.min(width, height)));
  return scale / spacing;
}

export function firstLevel(zoom) {
  return Math.max(finest, Math.min(coarsest, Math.ceil(-Math.log2(zoom))));
}

// Match the shader's fade for picking and labels.
export function visibility(level, zoom) {
  const amount = Math.min(1, Math.max(0, (2 ** level * zoom - 1) / .65));
  return amount * amount * (3 - 2 * amount);
}
