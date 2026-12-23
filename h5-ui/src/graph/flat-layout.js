import { adjacency } from './layout-core.js';
import { naturalLayoutLimit } from './layout.js';
import { flatOverview, flatRelations } from './flat-overview.js';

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
export function createFlatStep(nodes, {offsets,links}, ends) {
  if (nodes.length > naturalLayoutLimit) return null;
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

function runFlatWorker(input, calculate, ready, failed) {
  let worker, done = false;
  function cancel() {
    done = true;
    worker?.terminate();
    worker = null;
  }
  function finish(result) {
    if (done) return;
    cancel();
    ready(result);
  }
  function fallback() {
    if (done) return;
    let result;
    try { result = calculate(input); }
    catch (error) { cancel(); failed?.(error); return; }
    finish(result);
  }
  globalThis.queueMicrotask(() => {
    if (done) return;
    const { Worker, URL } = globalThis;
    if (!Worker) return fallback();
    try {
      worker = new Worker(new URL('./flat-worker.js', import.meta.url), { type: 'module' });
      worker.onmessage = event => finish(event.data);
      worker.onerror = worker.onmessageerror = event => {
        event.preventDefault?.();
        fallback();
      };
      worker.postMessage(input);
    } catch {
      fallback();
    }
  });
  return cancel;
}

// 先用球面快照独立排布平面点，不等待完整关系，也不写入球面布局。
export function prepareFlatLayout(topology, layout, ready, failed) {
  const { ids, degrees, totalEdges, ends } = topology;
  const detail = layout.offsets && layout.links
    ? {offsets:layout.offsets,links:layout.links}
    : adjacency(ids.length,ends);
  const input = {xy:layout.display ?? layout.xy, offsets:detail.offsets, levels:layout.levels,
    ends, degrees, totalEdges};
  return runFlatWorker(input,flatOverview,model => {
    const step = createFlatStep(model.nodes,detail,ends);
    ready({...model,step,detail,ends,partial:totalEdges > ends.length/2});
  },failed);
}

export function completeFlatLayout(topology, model, ready, loadFull, failed) {
  const { ids, degrees, totalEdges, ends, owner } = topology;
  if (!model.partial || !loadFull || !degrees || totalEdges > 300_000) return null;
  const request = new globalThis.AbortController();
  let cancelWorker;
  globalThis.queueMicrotask(async () => {
    if (request.signal.aborted) return;
    try {
      const full = await loadFull(request.signal);
      if (request.signal.aborted) return;
      if (full && full.owner !== owner) throw new Error('AUTH_REQUIRED');
      if (!full) { ready(null); return; }
      // 对齐和排序在 Worker 内完成，只复制当前点坐标和轻量重点标记。
      const xy = new Float32Array(ids.length*2), leaders = new Uint8Array(ids.length);
      for (const p of model.nodes) {
        xy[p.id*2] = p.x;
        xy[p.id*2+1] = p.y;
        leaders[p.id] = p.lead;
      }
      const input = {topology:{ids,degrees,totalEdges,ends,owner},
        full:{ids:full.ids,ends:full.ends,owner:full.owner}, xy, leaders, overview:model.layers[0].edges};
      cancelWorker = runFlatWorker(input,flatRelations,result => {
        if (!request.signal.aborted) ready(result);
      },() => {
        if (!request.signal.aborted) ready(null);
      });
    } catch (error) {
      if (request.signal.aborted) return;
      if (['AUTH_REQUIRED','AUTH_SESSION_REPLACED','FORBIDDEN','ASSET_GRAPH_DISABLED'].includes(error.message)) failed?.(error);
      else ready(null);
    }
  });
  return () => { request.abort(); cancelWorker?.(); };
}
