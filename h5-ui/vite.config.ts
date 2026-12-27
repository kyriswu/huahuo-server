import { defineConfig } from 'vite';
import { resolve } from 'node:path';
import { createMockFixture, graphPage } from './src/graph/mock-data.js';
import { buildGraph, chronologicalNodes } from '../shared-ui/asset-graph/model.js';
import { createOverviewLayout } from '../shared-ui/asset-graph/layout.js';

const demoLayoutModule = 'virtual:asset-graph-demo-layout';

export default defineConfig({
  base: '/',
  plugins: [{
    // Shadow DOM 使用 ?url 编译后的样式，直接在 HTML 引用会额外输出未解析 @import 的源文件。
    name: 'asset-graph-style-preload',
    transformIndexHtml(_, { path, bundle }) {
      if (path !== '/knowledge-graph.html') return;
      const css = Object.values(bundle ?? {}).find(file =>
        file.type === 'asset' && file.names.includes('component.css'));
      if (!css) return;
      const href = '/' + css.fileName;
      return [{ tag: 'link', attrs: { rel: 'preload', as: 'style', href } }];
    },
  }, {
    name: 'asset-graph-demo-layout',
    resolveId(id) {
      if (id === demoLayoutModule) return '\0' + demoLayoutModule;
    },
    async load(id) {
      if (id !== '\0' + demoLayoutModule) return;
      const layouts: Record<string, unknown> = {};
      for (const mode of ['1', 'sample']) {
        const { data } = await graphPage(createMockFixture(mode), new URLSearchParams()).json();
        const graph = buildGraph({ nodes: chronologicalNodes(data.nodes), edges: data.edges });
        const { snapshot } = createOverviewLayout(graph);
        // 构建时生成固定模拟首屏的布局，控制传输体积。
        const positions = snapshot.positions.map(([x, y, vx, vy]) => [
          Math.round(x * 100) / 100, Math.round(y * 100) / 100,
          Math.round(vx * 10000) / 10000, Math.round(vy * 10000) / 10000,
        ]);
        layouts[mode] = { ...snapshot, positions };
      }
      return 'export default ' + JSON.stringify(layouts) + ';';
    },
  }],
  server: { host: '127.0.0.1', port: 4174, strictPort: true },
  build: {
    outDir: '../dist/h5-ui', emptyOutDir: true,
    rollupOptions: { input: {
      index: resolve(import.meta.dirname, 'index.html'),
      graph: resolve(import.meta.dirname, 'knowledge-graph.html'),
      membership: resolve(import.meta.dirname, 'membership.html'),
      costs: resolve(import.meta.dirname, 'costs.html'),
    } },
  },
});
