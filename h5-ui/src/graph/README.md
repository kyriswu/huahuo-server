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

- H5 首屏沿用原有最多 100 个节点、200 条边的局部接口。后台 GET `/api/v1/asset-graph?view=topology` 获取当前账号全局拓扑，最多 50,000 个节点与 300,000 条真实去重关系。全量查询使用独立限流。超出容量或 WebGL2 不可用时，保留有界局部浏览和全库搜索。
- 二进制格式为 16 字节头部（HAG1、节点数和边数按小端 uint32 编码、保留字段），逐节点 16 字节 UUID，逐边两个小端 uint32 节点下标，再按边顺序存 uint8 优先级。支持 gzip。未传输标题或原文。
- GET `/api/v1/asset-graph?view=assets&q=...` 按当前账号资产标题查找最多 30 个结果。GET `/api/v1/asset-graph?view=assets&ids=...` 批量读取最多 100 份当前可见资产的标题元数据。可见标题按需加载，客户端缓存有界。所有视图复用已接入鉴权网关的同一路径。
- 概览已含所有节点和边时直接用 Canvas2D 展示。较大图谱在 Web Worker 中生成力导向坐标，先发布初步布局，再完成剩余迭代。IndexedDB 只存与已验证拓扑哈希匹配的坐标和每点 1 字节的显示层级。焦点页沿用最多 20 个邻居的分页。
- 不超过 2,000 个节点的全景采用原有圆内散点和力导向布局，较大的全景通过 d3-force 的多体力空间近似继续计算力导向坐标。全景布局在 Worker 内运行。WebGL2 远景按区域优先保留关联多的节点，尽量带出一个真实邻居，优先直接联系。半径随完整拓扑中不同邻居的数量递增，增长幅度逐步减小。放大时在原位渐显更多点和线，拖动时复用视口外的缓冲区，绘制最多 6,000 条边。Canvas2D 叠加标题和高亮。
- 放大并停稳时按需读取局部标题，新增标题约 170 毫秒内渐显。缩放和浏览均不调用模型。
- 本地开发用 `/knowledge-graph?mock=small` 查看 40 个节点，`?mock=regular` 查看 1,500 个节点，`?mock=medium` 查看 3,000 个节点的混合关系图。`?mock=scale` 和 `?mock=scale-cold` 使用两组不同 ID 的 50,000 节点、300,000 边合成图，交替切换可验证缓存未命中。
