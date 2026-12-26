import { renderGraph } from './page.js';

const {document, location} = globalThis;
renderGraph().catch(() => {
  const retry = document.createElement('button');
  retry.textContent = '图谱加载失败，点击重试';
  retry.onclick = () => location.reload();
  document.body.replaceChildren(retry);
});
