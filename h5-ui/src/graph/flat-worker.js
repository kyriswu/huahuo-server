import { flatOverview, flatRelations } from './flat-overview.js';

// 首屏投影坐标，补全时对齐资产 ID 与邻接数据，均不重跑力导向模拟。
globalThis.onmessage = ({ data }) => {
  if (data.full) {
    const completion = flatRelations(data);
    const transfer = completion ? [completion.ends.buffer,completion.detail.offsets.buffer,
      completion.detail.links.buffer,completion.added.buffer] : [];
    globalThis.postMessage(completion,transfer);
  } else globalThis.postMessage(flatOverview(data));
};
