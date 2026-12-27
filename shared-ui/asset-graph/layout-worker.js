import { adjacency, computeLayout } from './layout-core.js';
import { createLayout, naturalLayoutLimit } from './layout.js';
import { detailLevels } from './regions.js';
import { overviewDisplay } from './overview-display.js';

// 显示投影在 worker 内一次完成。xy 和 levels 保留原值，供选边与下次增量布局使用。
function send(layout) {
  const display = overviewDisplay(layout.xy);
  if (display !== layout.xy) layout.display = display;
  // 预览后仍需 offsets 做最终分层，只有非空的 links 会留在主线程复用。
  const transfer = [layout.xy.buffer, layout.levels.buffer];
  if (layout.display) transfer.push(display.buffer);
  if (!layout.initial) transfer.push(layout.offsets.buffer);
  if (layout.links?.byteLength) transfer.push(layout.links.buffer);
  globalThis.postMessage(layout, transfer);
}

globalThis.onmessage = ({data}) => {
  const { count, ends, priorities, seed, cachedLevels } = data;
  if (cachedLevels) {
    const { offsets, links } = adjacency(count, ends);
    send({ xy: seed, levels: cachedLevels, offsets, links });
    return;
  }
  function preview(xy, offsets, links) {
    const levels = detailLevels(xy, offsets);
    send({ xy, levels, offsets, links, initial: true });
  }
  let layout;
  if (count <= naturalLayoutLimit && !seed) {
    const edges = [];
    for (let i=0;i<ends.length;i+=2) edges.push({a:ends[i],b:ends[i+1],displayPriority:priorities[i/2]});
    const {offsets,links}=adjacency(count,ends);
    const coordinates=nodes=>Float32Array.from(nodes.flatMap(({x,y})=>[x,y]));
    const onPreview=count>=500?nodes=>preview(coordinates(nodes),offsets,links):undefined;
    const {nodes}=createLayout({nodes:Array(count).fill(null),edges},null,null,onPreview);
    layout={xy:coordinates(nodes),offsets,links};
  } else {
    layout = computeLayout(count, ends, seed, count > naturalLayoutLimit ? preview : undefined, priorities);
  }
  const levels = detailLevels(layout.xy, layout.offsets);
  if (!layout.links.byteLength && ends.length) delete layout.links;
  send({ ...layout, levels });
};
