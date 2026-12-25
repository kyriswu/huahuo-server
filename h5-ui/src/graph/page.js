import './page.css';
import { createAppBridge } from '../app-bridge.js';
import { createGraphApi } from './api.js';
import { createGraphSession } from './session.js';
import { createGraphNavigation } from './navigation.js';
import { chronologicalNodes } from './model.js';
import { createAssetGraphView } from './view.js';

const { document, location } = globalThis;

export async function renderGraph() {
  let mock, initialLayout, bridge, session, navigation, ui;
  let disposed = false;
  const theme = document.querySelector('meta[name="theme-color"]');
  const initialColor = theme?.content || '#090a10';

  // 全屏时安全区在图谱组件外，跟随实际显示的视图切换，避免布局准备期间提前变色。
  function setProjectionColor(flat) {
    const color = flat ? '#1d1d1d' : initialColor;
    document.documentElement.style.backgroundColor = color;
    if (theme) theme.content = color;
  }

  function windowVisible() {
    if (!document.hidden) void navigation?.refreshViewport();
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    globalThis.removeEventListener('pagehide', dispose);
    document.removeEventListener('visibilitychange', windowVisible);
    navigation?.dispose();
    if (session) session.dispose();
    else bridge?.dispose();
    mock?.dispose();
    ui?.destroy();
    setProjectionColor(false);
    document.body.replaceChildren();
  }

  try {
    if (import.meta.env.DEV) {
      const mode = new globalThis.URLSearchParams(location.search).get('mock');
      if (mode && mode !== '0' && mode !== 'false') {
        const [{ installMock }, { default: layouts }] = await Promise.all([
          import('./mock.js'),
          import('virtual:asset-graph-demo-layout'),
        ]);
        initialLayout = layouts[mode === 'sample' ? 'sample' : '1'];
        mock = installMock(mode, () => {
          dispose();
          mock.showHome();
        });
      }
    }

    const container = document.createElement('div');
    container.id = 'graph-page';
    document.body.replaceChildren(container);
    bridge = createAppBridge();
    const api = createGraphApi({ callApp: bridge.callApp, fetch: mock?.fetch });
    ui = createAssetGraphView(container, {
      modal: true,
      appNavigation: true,
      simulation: Boolean(mock),
      initialLayout,
      onFocus: assetId => session.focus(assetId),
      onOverview: () => session.back(),
      onMore: () => session.more(),
      onRefresh: () => session.refresh(),
      onAssetOpen: assetId => session.open(assetId),
      onSearch: (query,signal)=>api.search(query,signal),
      onFlatTopology: signal => api.fullTopology(signal),
      onMetadata: (ids,signal)=>api.assets(ids,signal),
      onTitleChange: title => navigation?.setTitle(title),
      onProjectionChange: setProjectionColor,
    });
    navigation = createGraphNavigation(bridge, ui.backButton, ui.notice, safeArea => {
      for (const side of ['top', 'right', 'bottom', 'left']) {
        container.style.setProperty('--graph-host-' + side, Math.ceil(safeArea?.[side] ?? 0) + 'px');
      }
    }, height => ui.setVisibleHeight(height));
    session = createGraphSession(api, bridge, {
      ...ui,
      waiting(pending) {
        ui.waiting(pending);
        if (!pending) void navigation.refreshViewport();
      },
      prepareOverview: page => ui.prepareOverview(chronologicalNodes(page.nodes)),
      present(page, focusAssetId, saved) {
        // 概览按时间布局，关联保留接口的稳定顺序，追加时旧下标不变。
        if (focusAssetId) return ui.presentDrawer(page,focusAssetId,saved);
        const nodes = chronologicalNodes(page.nodes);
        // 全图接口按创建时间、资产 ID 升序返回。以全图快照为准，避免首屏之后有新增或删除。
        const ids = page.topology?.ids;
        const latestAssetId = ids?.[ids.length-1] ?? nodes[nodes.length-1]?.assetId;
        const visible={ ...page, nodes, latestAssetId };
        ui.present(visible, null, saved);
        if (page.topology) {
          page.metadata=visible.metadata;
          page.topology=visible.topology;
        }
      },
    });
    globalThis.addEventListener('pagehide', dispose, { once: true });
    document.addEventListener('visibilitychange', windowVisible);
    // 从浏览器往返缓存恢复也应重新核对当前账号。
    globalThis.addEventListener('pageshow', event => {
      if (event.persisted) location.reload();
    });
    mock?.bindNavigation(navigation.setVisible, ui.simulationButton);
    // 网页返回键在样式加载后可用，再交接 App 原生顶栏。
    const styled = ui.ready.then(ready => {
      if (disposed) return;
      if (!ready) throw new Error('GRAPH_STYLE_UNAVAILABLE');
      void navigation.setVisible(false);
    });
    navigation.setTitle('知识图谱');
    await Promise.all([styled,session.refresh()]);
  } catch (error) {
    dispose();
    throw error;
  }
}
