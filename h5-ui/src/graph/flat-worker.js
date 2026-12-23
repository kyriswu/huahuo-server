import { settlePlane } from './flat-fast-force.js';
import { flatDetail } from './flat-detail.js';
import { createLayout } from './layout.js';

globalThis.onmessage = ({ data: { count, edges, degrees, xy, ends, priorities } }) => {
  if (xy) {
    // 超大图复用已有坐标，拖动时只模拟附近节点，避免整图逐帧计算。
    const nodes = count <= 15_000 && ends.length / 2 <= 100_000
      ? settlePlane(count, ends, degrees, priorities) : null;
    const coords = nodes ? Float64Array.from({length:count*2}, (_,i) =>
      i % 2 ? nodes[i>>1].y : nodes[i>>1].x) : xy;
    const detail = flatDetail(coords, ends, degrees);
    globalThis.postMessage({nodes, detail}, Object.values(detail).map(values => values.buffer));
    return;
  }
  // 小图连同速度一起交还给主线程，拖动直接延续原有弹性。
  const graph = { nodes: Array(count).fill(null), edges, degrees };
  const { nodes } = createLayout(graph, null, null, undefined, { flat: true });
  globalThis.postMessage(nodes.map(({ x, y, vx, vy }) => [x, y, vx, vy]));
};
