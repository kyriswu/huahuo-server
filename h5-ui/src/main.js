import brandLogoUrl from './brand-logo.png';
import privacy from './privacy.html?raw';
import terms from './terms.html?raw';

const { location, document } = globalThis;
const path = location.pathname.replace(/\/$/, '');

if (location.pathname === '/') {
  document.title = '无限花火 · 你的 AI 创作搭档';
  document.querySelector('meta[name="viewport"]').content = 'width=device-width, initial-scale=1, viewport-fit=cover';
  document.documentElement.classList.add('product-page');
  document.body.classList.add('product-page');
  document.body.replaceChildren();
  import('./home/app.js').catch(() => {
    const retry = document.createElement('button');
    retry.textContent = '官网加载失败，点击重试';
    retry.onclick = () => location.reload();
    document.body.replaceChildren(retry);
  });
} else if (path === '/download/app') {
  document.title = '下载无限花火 App';
  document.querySelector('meta[name="viewport"]').content = 'width=device-width, initial-scale=1, viewport-fit=cover';
  document.documentElement.classList.add('product-page');
  document.body.classList.add('product-page', 'download-page');
  document.body.replaceChildren();
  import('./download/app.js').catch(() => {
    const retry = document.createElement('button');
    retry.textContent = '下载页加载失败，点击重试';
    retry.onclick = () => location.reload();
    document.body.replaceChildren(retry);
  });
} else if (path === '/knowledge-graph') {
  document.title = '知识图谱 · 无限花火';
  document.querySelector('meta[name="viewport"]').content = 'width=device-width, initial-scale=1, viewport-fit=cover';
  document.querySelector('meta[name="theme-color"]').content = '#090a10';
  document.documentElement.classList.add('graph-page');
  document.body.replaceChildren();
  import('./graph/page.js').then(({ renderGraph }) => renderGraph()).catch(() => {
    const retry = document.createElement('button');
    retry.textContent = '图谱加载失败，点击重试';
    retry.onclick = () => location.reload();
    document.body.replaceChildren(retry);
  });
} else if (path === '/help' || path === '/guide') {
  document.documentElement.classList.add('help-page');
  document.body.classList.add('help-page');
  import('./help.js').then(({ renderHelpPage }) => renderHelpPage());
} else {
  const pages = { '/privacy': privacy, '/terms': terms };
  const page = pages[path];
  if (page) {
    const main = document.querySelector('main');
    main.className = 'policy';
    main.innerHTML = page;
    const brandLogo = main.querySelector('img[data-brand-logo]');
    if (brandLogo) brandLogo.src = brandLogoUrl;
    document.title = main.querySelector('h1').textContent;
    document.getElementById(location.hash.slice(1))?.scrollIntoView();
  }
}
