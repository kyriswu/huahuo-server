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
- 点击节点选中资产，可以按页查看当前数据中的关联或通过 `onAssetOpen(assetId)` 打开宿主提供的资产详情。配置了摘录时支持摘录搜索和查看。未接入资产详情回调时可在组件内查看标题与摘录。
- `onBack()`、`onRefresh()` 均为可选回调。独立全屏 H5 通过 `modal: true` 使用原生模态弹层，嵌入页面默认使用组件内的搜索与详情面板。
- `setData(data)` 重建视图，大图按稳定资产 ID 复用已知坐标，标题、摘录和关系说明使用新数据。`destroy()` 释放实例的动画帧、尺寸监听、缩放计时器和手势，并移除组件。
- `initialLayout` 是可选的初始布局快照，格式与 `layout.js` 的 `createOverviewLayout(buildGraph(data)).snapshot` 一致。组件按数据拓扑匹配快照。

生产 H5 使用 App 通道及真实资产图谱接口。本地开发可用 `/knowledge-graph?mock=1` 或 `?mock=sample`，Vite 为固定的模拟首屏生成初始布局。模拟资产与布局数据仅在开发模式加载。


## 大图读取与渲染

- H5 首屏沿用原有最多 100 个节点、200 条边的局部接口。后台 GET `/api/v1/asset-graph/topology` 获取当前账号全局拓扑，最多 50,000 个节点与 300,000 条真实去重关系。全量查询使用独立限流。超出容量或 WebGL2 不可用时，保留有界局部浏览和全库搜索。
- 二进制格式为 16 字节头部（HAG1、节点数和边数按小端 uint32 编码、保留字段），逐节点 16 字节 UUID，逐边两个小端 uint32 节点下标，再按边顺序存 uint8 优先级。支持 gzip。未传输标题或原文。
- GET `/api/v1/asset-graph/assets?q=...` 按当前账号资产标题查找最多 30 个结果。GET `/api/v1/asset-graph/assets?ids=...` 批量读取最多 100 份当前可见资产的标题元数据。可见标题按需加载，客户端缓存有界。
- Web Worker 按连通分量、广度优先布局与有界网格排斥迭代生成坐标。IndexedDB 仅存与已验证拓扑哈希匹配的坐标。WebGL2 批量绘制节点与有界代表性连线，Canvas2D 绘制可见标题和高亮。平移缩放由相机变换完成。焦点页按原有最多 20 邻居的接口分页。
- 本地容量模拟路径为 `/knowledge-graph?mock=scale` 和 `?mock=scale-cold`，使用 50,000 节点和 300,000 边的固定合成图。模拟模式仅在开发构建中可用。
