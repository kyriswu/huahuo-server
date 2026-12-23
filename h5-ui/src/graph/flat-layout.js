import { createPlaneStep } from './flat-fast-force.js';
import { alignedFlatEnds, flatDetail } from './flat-detail.js';
import { createLayout, naturalLayoutLimit } from './layout.js';

// 画布每放大 1.3 倍，点径只增加全景值的 2%，最粗为 6 个 CSS 像素。
export function dotScale(relativeZoom) {
  const steps = Math.log(relativeZoom) / Math.log(1.3);
  return 1 + .02 * Math.max(-3, Math.min(10, steps));
}

export function overviewRadius(degree, factor, pivot = 0) {
  // 大图拉开常见度数的大小差异。以全图为准，收起连线时点径不随之改变。
  const ratio = pivot ? (degree / pivot) ** 3 : 0;
  const diameter = pivot ? 1.55 + 4.45 * ratio / (1 + ratio) : 1.55 + 4 * degree / (degree + 14);
  return Math.min(6, diameter * factor) / 2;
}

export function layerOpacity(start, zoomStops) {
  const t = Math.min(1, Math.max(0, (zoomStops - start) / .5));
  return t * t * (3 - 2 * t);
}

// 只在初始化时排序。短边优先，同时避免少数中心点占满全景。
function linkLayers(nodes, edges) {
  const limit = Math.max(16, Math.round(nodes.length * .12));
  if (edges.length <= limit) return [{ start: -Infinity, edges }];
  const ranked = edges.map(edge => {
    const p = nodes[edge.a], q = nodes[edge.b];
    const length = Math.hypot(p.x - q.x, p.y - q.y);
    const weight = 1 + .42 * Math.log2(1 + Math.max(p.degree, q.degree));
    return { edge, score: length / weight };
  }).sort((a, b) => a.score - b.score);
  const overview = [], later = [];
  const used = new Uint8Array(nodes.length);
  for (const { edge } of ranked) {
    const { a, b } = edge;
    if (overview.length < limit && used[a] < 3 && used[b] < 3) {
      overview.push(edge);
      used[a]++;
      used[b]++;
    } else later.push(edge);
  }

  // 连线分组渐显，画布放大至 8 倍时所有层均已展开。
  const layers = [{ start: -Infinity, edges: overview }];
  const span = Math.log1p(later.length / limit);
  for (const [index, edge] of later.entries()) {
    const start = Math.floor(20 * Math.log1p(index / limit) / span) / 8;
    if (layers.at(-1).start !== start) layers.push({ start, edges: [] });
    layers.at(-1).edges.push(edge);
  }
  return layers;
}

// 平面视图独占可拖动的点和边，不向球面布局、缓存或拓扑写入显示状态。
export function prepareFlatLayout(topology, layout, ready, loadFull, failed) {
  const { ids, degrees } = topology;
  const count = ids.length;
  const large = count > naturalLayoutLimit;
  let worker, request, done = false;
  function cancel() {
    done = true;
    request?.abort();
    worker?.terminate();
    worker = null;
  }

  globalThis.queueMicrotask(async () => {
    if (done) return;
    let { ends, priorities } = topology;
    if (large && loadFull && topology.totalEdges > ends.length / 2 && topology.totalEdges <= 300_000) {
      request = new globalThis.AbortController();
      try {
        const full = await loadFull(request.signal);
        if (done) return;
        if (full && full.owner !== topology.owner) throw new Error('AUTH_REQUIRED');
        const complete = alignedFlatEnds(topology, full);
        if (complete) {
          ends = complete;
          priorities = full.priorities;
        }
      } catch (error) {
        if (done) return;
        if (['AUTH_REQUIRED','AUTH_SESSION_REPLACED','FORBIDDEN','ASSET_GRAPH_DISABLED'].includes(error.message)) {
          cancel();
          failed?.(error);
          return;
        }
        // 网络异常或全量超过上限时仍可使用原快照，切换后标明缺少部分边。
      }
      request = null;
    }
    const edges = [];
    if (!large) {
      for (let i = 0; i < ends.length; i += 2) edges.push({ a: ends[i], b: ends[i + 1] });
    }
    function finish(positions) {
      if (done) return;
      cancel();
      let nodes, step = null;
      if (!large) {
        const graph = { nodes: Array(count).fill(null), edges, degrees };
        const initial = positions ?? ids.map((_, i) => [layout.xy[i * 2], layout.xy[i * 2 + 1], 0, 0]);
        ({ nodes, step } = createLayout(graph, null, initial, undefined, { flat: true }));
      } else {
        const detail = positions?.detail ?? flatDetail(layout.xy, ends, degrees);
        nodes = positions?.nodes ?? ids.map((_, id) => ({
          id, x: layout.xy[id * 2], y: layout.xy[id * 2 + 1],
          degree: degrees?.[id] ?? detail.offsets[id + 1] - detail.offsets[id],
        }));
        if (positions?.nodes) step = createPlaneStep(nodes, ends, priorities);
        ready({ nodes, detail, ends, step, partial: topology.totalEdges > ends.length / 2 });
        return;
      }
      ready({ nodes, layers: linkLayers(nodes, edges), step });
    }

    const { Worker, URL } = globalThis;
    // 很稀疏的图直接计算索引，避免启动线程的开销。
    if (!Worker || (large && count + ends.length < 4000)) return finish();
    try {
      worker = new Worker(new URL('./flat-worker.js', import.meta.url), { type: 'module' });
      worker.onmessage = event => finish(event.data);
      worker.onerror = worker.onmessageerror = event => {
        event.preventDefault?.();
        finish();
      };
      worker.postMessage(large ? { count, xy: layout.xy, ends, degrees, priorities } : { count, edges, degrees });
    } catch {
      finish();
    }
  });
  return cancel;
}
