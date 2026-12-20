# 公共资产图谱组件

`component.js` 导出 `mountAssetGraph`，可以在网站的普通页面或 React/Vue 组件内挂载。使用项目现有的 Vite 构建，组件本身没有第三方 UI 框架依赖。H5 的 App 会话、分页和 v2 导航由 `page.js` 接入共用展示层 `view.js`。

```html
<div id="asset-graph" style="width: 100%; height: 480px;"></div>
```

```js
import { mountAssetGraph } from './graph/component.js';

const graph = mountAssetGraph(document.getElementById('asset-graph'), {
  nodes: [
    { assetId: 'a', title: '采访提纲', excerpt: '可选摘录' },
    { assetId: 'b', title: '采访记录' },
  ],
  edges: [{ sourceId: 'a', targetId: 'b' }],
}, {
  onAssetOpen(assetId) {
    // 接入网站自己的资产详情入口
    console.log(assetId);
  },
});

// 切换工作区或接收到新的图谱数据时。
graph.setData({ nodes: [], edges: [] });

// 页面或组件卸载时。
graph.destroy();
```

- 容器需要有明确的宽、高。组件跟随容器缩放，样式在 Shadow DOM 内部生效，同页可以挂载多个实例。
- 数据使用 `GET /api/v1/asset-graph` 的 `nodes` 与 `edges` 结构。节点需要 `assetId`、`title`，可选 `excerpt`。关系需要 `sourceId`、`targetId`，`displayPriority` 为 1 时显示虚线，2 或 3 时显示实线，宿主未提供则沿用实线。可选 `evidence`。鉴权及请求由宿主页面处理。
- 点击节点选中资产，可以查看当前数据中的直接关联或通过 `onAssetOpen(assetId)` 打开宿主提供的资产详情。配置了摘录时支持摘录搜索和查看。未接入资产详情回调时可在组件内查看标题与摘录。
- `onBack()`、`onRefresh()` 均为可选回调。独立全屏 H5 通过 `modal: true` 使用原生模态弹层，嵌入页面默认使用组件内的搜索与详情面板。
- `setData(data)` 重建视图，资产 ID 和关系的顺序一致时复用初始布局。标题、摘录和关系说明使用新数据。`destroy()` 释放实例的动画帧、尺寸监听、缩放计时器和手势，并移除组件。
- `initialLayout` 是可选的初始布局快照，格式与 `layout.js` 的 `createOverviewLayout(buildGraph(data)).snapshot` 一致。组件按数据拓扑匹配快照。

生产 H5 使用 App 通道及真实资产图谱接口。本地开发可用 `/knowledge-graph?mock=1` 或 `?mock=sample`，Vite 为固定的模拟首屏生成初始布局。模拟资产与布局数据仅在开发模式加载。
