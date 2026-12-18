import { createAssetGraphView } from './view.js';

/**
 * 用宿主提供的节点和关系挂载图谱。宿主负责数据请求及资产详情入口。
 */
export function mountAssetGraph(container, data = { nodes: [], edges: [] }, options = {}) {
  let current = data, focus = null, overviewState = null, destroyed = false;
  const view = createAssetGraphView(container, {
    ...options,
    onFocus(assetId) {
      if (focus === null) overviewState = view.snapshot();
      focus = assetId;
      view.present(current, focus);
    },
    onOverview() {
      focus = null;
      view.present(current, null, overviewState);
      overviewState = null;
    },
  });

  function setData(next) {
    if (destroyed) return;
    current = next;
    focus = null;
    overviewState = null;
    view.present(current);
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    current = overviewState = null;
    view.destroy();
  }

  try {
    setData(data);
  } catch (error) {
    destroy();
    throw error;
  }
  return { setData, destroy };
}
