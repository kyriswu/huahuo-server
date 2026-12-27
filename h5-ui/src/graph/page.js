import './page.css';
import { createAppBridge } from '../app-bridge.js';
import { createAppGraphHost } from './host.js';
import { applyPageSafeArea, createPageNavigation } from '../page-nav.js';
import { mountRemoteAssetGraph } from '../../../shared-ui/asset-graph/remote.js';

const { document, location } = globalThis;

export async function renderGraph() {
  let mock, initialLayout, bridge, graph, navigation;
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
    if (graph) graph.destroy();
    else bridge?.dispose();
    mock?.dispose();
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
    container.className = 'app-fullscreen';
    document.body.replaceChildren(container);
    bridge = createAppBridge();
    graph = mountRemoteAssetGraph(container, {
      ...createAppGraphHost(bridge),
      fetch: mock?.fetch,
      modal: true,
      appNavigation: true,
      simulation: Boolean(mock),
      initialLayout,
      onTitleChange: title => navigation?.setTitle(title),
      onProjectionChange: setProjectionColor,
      onWaiting(pending) {
        if (!pending && !disposed) void navigation?.refreshViewport();
      },
    });
    const { backButton, notice, setVisibleHeight, simulationButton } = graph.navigation;
    navigation = createPageNavigation(bridge, backButton, notice,
      safeArea => applyPageSafeArea(container, safeArea), setVisibleHeight);
    globalThis.addEventListener('pagehide', dispose, { once: true });
    document.addEventListener('visibilitychange', windowVisible);
    // 从浏览器往返缓存恢复也应重新核对当前账号。
    globalThis.addEventListener('pageshow', event => {
      if (event.persisted) location.reload();
    });
    mock?.bindNavigation(navigation.setVisible, simulationButton);
    // 网页返回键在样式加载后可用，再交接 App 原生顶栏。
    const styled = graph.stylesReady.then(ready => {
      if (disposed) return;
      if (!ready) throw new Error('GRAPH_STYLE_UNAVAILABLE');
      void navigation.setVisible(false);
    });
    navigation.setTitle('知识图谱');
    await Promise.all([styled, graph.ready]);
  } catch (error) {
    dispose();
    throw error;
  }
}
