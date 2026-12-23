import { adjacency } from './layout-core.js';
import { alignedFlatEnds } from './flat-detail.js';
import { naturalLayoutLimit } from './layout.js';
import { flatOverview } from './flat-overview.js';

// 画布每放大 1.3 倍，点径只增加全景值的 2%，最粗为 6 个 CSS 像素。
export function dotScale(relativeZoom) {
  const steps = Math.log(relativeZoom) / Math.log(1.3);
  return 1 + .02 * Math.max(-3, Math.min(10, steps));
}

export function overviewRadius(degree, factor, pivot = 0) {
  const ratio = pivot ? (degree / pivot) ** 3 : 0;
  const diameter = pivot ? 1.55 + 4.45 * ratio / (1 + ratio) : 1.55 + 4 * degree / (degree + 14);
  return Math.min(6, diameter * factor) / 2;
}

export function layerOpacity(start, zoomStops) {
  const t = Math.min(1, Math.max(0, (zoomStops - start) / .5));
  return t * t * (3 - 2 * t);
}

// 拖动只牵动近邻。对布局施加位移差，避免一碰就让整个圆盘重新按边长收缩。
function elasticity(nodes, {offsets,links}, ends) {
  const rest = nodes.map(({x,y}) => ({x,y}));
  for (const p of nodes) p.vx = p.vy = 0;
  let previous;
  return (energy, held) => {
    if (previous && previous !== held) {
      // 放手后保留拖动结果，只做小幅回弹。
      const anchor = rest[previous.id];
      anchor.x += .83*(previous.x-anchor.x);
      anchor.y += .83*(previous.y-anchor.y);
    }
    previous = held;
    for (const p of nodes) {
      if (p === held) {
        p.vx = p.vy = 0;
        continue;
      }
      const dx = p.x-rest[p.id].x, dy = p.y-rest[p.id].y;
      const first = offsets[p.id], last = offsets[p.id+1];
      let x = 0, y = 0;
      for (let i=first; i<last; i++) {
        const k = links[i]*2;
        const id = ends[k] === p.id ? ends[k+1] : ends[k];
        x += nodes[id].x-rest[id].x;
        y += nodes[id].y-rest[id].y;
      }
      const share = .45/Math.max(1,last-first);
      p.vx = .62*(p.vx+energy*(share*x-dx));
      p.vy = .62*(p.vy+energy*(share*y-dy));
    }
    for (const p of nodes) if (p !== held) {
      p.x += p.vx;
      p.y += p.vy;
    }
  };
}

// 平面视图独占可拖动的点和边，不向球面布局、缓存或拓扑写入显示状态。
export function prepareFlatLayout(topology, layout, ready, loadFull, failed) {
  const { ids, degrees, totalEdges } = topology;
  let { ends } = topology;
  let worker, request, done = false;
  function cancel() {
    done = true;
    request?.abort();
    worker?.terminate();
    worker = null;
  }

  globalThis.queueMicrotask(async () => {
    if (done) return;
    // 沿用大图补全机制。圆盘的常显线仍从原有球面候选选取，完整邻接用于放大、选中和拖动。
    if (ids.length > naturalLayoutLimit && loadFull && totalEdges > ends.length/2 && totalEdges <= 300_000) {
      request = new globalThis.AbortController();
      try {
        const full = await loadFull(request.signal);
        if (done) return;
        if (full && full.owner !== topology.owner) throw new Error('AUTH_REQUIRED');
        ends = alignedFlatEnds(topology,full) ?? ends;
      } catch (error) {
        if (done) return;
        if (['AUTH_REQUIRED','AUTH_SESSION_REPLACED','FORBIDDEN','ASSET_GRAPH_DISABLED'].includes(error.message)) {
          cancel();
          failed?.(error);
          return;
        }
      }
      request = null;
    }
    const detail = ends === topology.ends && layout.offsets && layout.links
      ? {offsets:layout.offsets,links:layout.links}
      : adjacency(ids.length,ends);
    const input = {xy:layout.display ?? layout.xy, offsets:detail.offsets, levels:layout.levels,
      ends, degrees, totalEdges, candidates:topology.ends};
    function finish(model) {
      if (done) return;
      cancel();
      model ??= flatOverview(input);
      const {nodes} = model;
      const step = nodes.length <= naturalLayoutLimit ? elasticity(nodes,detail,ends) : null;
      ready({...model,step,detail,ends,partial:totalEdges > ends.length/2});
    }

    const { Worker, URL } = globalThis;
    if (!Worker) return finish();
    try {
      worker = new Worker(new URL('./flat-worker.js', import.meta.url), { type: 'module' });
      worker.onmessage = event => finish(event.data);
      worker.onerror = worker.onmessageerror = event => {
        event.preventDefault?.();
        finish();
      };
      worker.postMessage(input);
    } catch {
      finish();
    }
  });
  return cancel;
}
