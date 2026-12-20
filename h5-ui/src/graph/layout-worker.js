import { adjacency, computeLayout } from './layout-core.js';
import { createLayout, naturalLayoutLimit } from './layout.js';
import { detailLevels } from './regions.js';

globalThis.onmessage = ({data}) => {
  const { count, ends, priorities, seed, cachedLevels } = data;
  if (cachedLevels) {
    const { offsets, links } = adjacency(count, ends);
    globalThis.postMessage({ xy: seed, levels: cachedLevels, offsets, links },
      [seed.buffer, cachedLevels.buffer, offsets.buffer, links.buffer]);
    return;
  }
  function preview(xy, offsets, links) {
    const levels = detailLevels(xy, offsets);
    const transfer = [xy.buffer, levels.buffer];
    if (links.byteLength) transfer.push(links.buffer);
    globalThis.postMessage({ xy, levels, offsets, links, initial: true },
      transfer);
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
  const transfer = [layout.xy.buffer, layout.offsets.buffer, levels.buffer];
  if (layout.links.byteLength) transfer.push(layout.links.buffer);
  else if (ends.length) delete layout.links;
  globalThis.postMessage({ ...layout, levels }, transfer);
};
