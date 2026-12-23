import { createLayout } from './layout.js';

// 只接收拓扑下标和度数。连同速度一起交还给主线程，拖动直接延续原有弹性。
globalThis.onmessage = ({ data: { count, edges, degrees } }) => {
  const graph = { nodes: Array(count).fill(null), edges, degrees };
  const { nodes } = createLayout(graph, null, null, undefined, { flat: true });
  globalThis.postMessage(nodes.map(({ x, y, vx, vy }) => [x, y, vx, vy]));
};
