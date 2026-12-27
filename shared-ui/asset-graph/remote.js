import { createGraphApi } from './api.js';
import { chronologicalNodes } from './model.js';
import { createGraphSession } from './session.js';
import { createAssetGraphView } from './view.js';

// 每次挂载独立持有凭证、请求和图谱状态。宿主只提供登录信息和页面交互。
export function mountRemoteAssetGraph(container, options) {
  const api = createGraphApi(options);
  let session, destroyed = false;
  const ui = createAssetGraphView(container, {
    modal: options.modal,
    appNavigation: options.appNavigation,
    simulation: options.simulation,
    initialLayout: options.initialLayout,
    onBack: options.onBack,
    onTitleChange: options.onTitleChange,
    onProjectionChange: options.onProjectionChange,
    onFocus: assetId => session.focus(assetId),
    onOverview: () => session.back(),
    onMore: () => session.more(),
    onRefresh: () => session.refresh(),
    onAssetOpen: options.onAssetOpen ? assetId => session.open(assetId) : undefined,
    onSearch: api.search,
    onFlatTopology: api.fullTopology,
    onMetadata: api.assets,
  });
  session = createGraphSession(api, options, {
    ...ui,
    waiting(pending) {
      ui.waiting(pending);
      options.onWaiting?.(pending);
    },
    prepareOverview: page => ui.prepareOverview(chronologicalNodes(page.nodes)),
    present(page, focusAssetId, saved) {
      // 关联保留接口的稳定顺序，概览以最新全图快照为准。
      if (focusAssetId) return ui.presentDrawer(page, focusAssetId, saved);
      const nodes = chronologicalNodes(page.nodes);
      const latestAssetId = page.topology?.ids.at(-1) ?? nodes.at(-1)?.assetId;
      const visible = { ...page, nodes, latestAssetId };
      ui.present(visible, null, saved);
      if (page.topology) {
        page.metadata = visible.metadata;
        page.topology = visible.topology;
      }
    },
  });

  const { backButton, notice, setVisibleHeight, simulationButton } = ui;
  return {
    navigation: { backButton, notice, setVisibleHeight, simulationButton },
    stylesReady: ui.ready,
    ready: Promise.all([ui.ready, session.refresh()]).then(([styled]) => styled && !destroyed),
    async refresh() {
      if (!destroyed) await session.refresh({ force: true });
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      session.dispose();
      ui.destroy();
    },
  };
}
