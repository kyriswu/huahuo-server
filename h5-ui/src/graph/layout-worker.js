import { adjacency, computeLayout } from './layout-core.js';
import { detailLevels } from './regions.js';

globalThis.onmessage = ({data}) => {
  const { count, ends, seed, cachedLevels } = data;
  if (cachedLevels) {
    const { offsets, links } = adjacency(count, ends);
    globalThis.postMessage({ xy: seed, levels: cachedLevels, offsets, links },
      [seed.buffer, cachedLevels.buffer, offsets.buffer, links.buffer]);
    return;
  }
  function preview(xy, offsets, links) {
    const levels = detailLevels(xy, offsets);
    globalThis.postMessage({ xy, levels, offsets, links, initial: true },
      [xy.buffer, levels.buffer, links.buffer]);
  }
  const layout = computeLayout(count, ends, seed, count > 3000 ? preview : undefined);
  const levels = detailLevels(layout.xy, layout.offsets);
  const transfer = [layout.xy.buffer, layout.offsets.buffer, levels.buffer];
  if (layout.links.byteLength) transfer.push(layout.links.buffer);
  else if (ends.length) delete layout.links;
  globalThis.postMessage({ ...layout, levels }, transfer);
};
