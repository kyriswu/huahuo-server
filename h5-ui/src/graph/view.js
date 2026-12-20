import stylesheetUrl from './component.css?url&no-inline';
import template from './component.html?raw';
import { buildGraph } from './model.js';
import { createCanvas } from './canvas.js';
import { createOverviewLayout } from './layout.js';

const { document, clearTimeout, setTimeout } = globalThis;

function text(tag, value) {
  const item = document.createElement(tag);
  item.textContent = value;
  return item;
}

function assetRow(asset, open, excerpt = '') {
  const row = document.createElement('button');
  row.className = 'row';
  const copy = document.createElement('span');
  copy.className = 'copy';
  copy.append(text('span', asset.title));
  if (excerpt) copy.append(text('small', excerpt));
  row.append(copy);
  row.onclick = open;
  return row;
}

// H5 与普通网页共用展示层。加载、分页和打开资产由宿主提供。
export function createAssetGraphView(container, {
  modal = false, appNavigation = false, simulation = false, initialLayout,
  onBack, onFocus, onOverview, onMore, onRefresh, onAssetOpen, onTitleChange,
} = {}) {
  const host = document.createElement('div');
  const shadow = host.attachShadow({ mode: 'open' });
  const stylesheet = document.createElement('link');
  stylesheet.rel = 'stylesheet';
  stylesheet.href = stylesheetUrl;
  const fragment = document.createElement('template');
  fragment.innerHTML = template;
  const root = fragment.content.firstElementChild;
  root.hidden = true;
  root.classList.toggle('app-navigation', appNavigation);
  shadow.append(stylesheet, root);

  const element = id => root.querySelector('#' + id);
  const play = element('play'), slider = element('zoom'), percent = element('percent');
  const finder = element('finder'), query = element('query'), results = element('results');
  const sheet = element('sheet'), details = element('details'), more = element('more');
  const open = element('open'), focus = element('focus'), back = element('back');
  const canvas = element('graph'), status = element('status'), retry = element('retry');
  const overlay = element('overlay');
  const header = root.querySelector('header'), footer = root.querySelector('footer');
  const controls = [header, element('stage'), element('selection'), footer];
  const openLabel = appNavigation ? '打开原件' : onAssetOpen ? '打开资产' : '查看详情';
  let view, cachedLayout = initialLayout, nodes = [], center = null, selected = null;
  let tooltipTimer, noticeTimer, destroyed = false;
  let resolveReady;
  const ready = new Promise(resolve => { resolveReady = resolve; });

  back.hidden = !appNavigation && !onBack;
  const simulationButton = element('simulation');
  simulationButton.hidden = !simulation;
  element('refresh').hidden = !onRefresh;
  open.textContent = openLabel;

  function showContent() {
    root.hidden = false;
    stylesheet.removeEventListener('load', showContent);
    stylesheet.removeEventListener('error', showContent);
    resolveReady(true);
    view?.resize();
  }

  function setOverlay(visible) {
    if (modal) return;
    overlay.hidden = !visible;
    for (const control of controls) control.inert = visible;
  }

  function openDialog(dialog) {
    if (modal) dialog.showModal();
    else {
      dialog.show();
      setOverlay(true);
    }
  }

  function closeDialog(dialog) {
    setOverlay(false);
    if (dialog.open) dialog.close();
  }

  const events = {
    stats({ count, links }) {
      const value = count + ' 份资产 · ' + links + ' 条关系';
      if (element('stats').textContent !== value) element('stats').textContent = value;
    },
    play(playing, done) {
      play.classList.toggle('playing', playing);
      play.setAttribute('aria-label', playing ? '暂停播放' : done ? '播放生长动画' : '继续播放');
    },
    zoom(value, scale, showPercent) {
      slider.value = value;
      slider.style.setProperty('--fill', value + '%');
      slider.setAttribute('aria-valuetext', scale + '%');
      clearTimeout(tooltipTimer);
      percent.hidden = !showPercent;
      if (showPercent) {
        percent.value = scale + '%';
        tooltipTimer = setTimeout(() => { percent.hidden = true; }, 750);
      }
    },
    tap(point, edge) {
      if (point || edge) view.finish();
      select(point?.id ?? null);
      if (edge) {
        element('sheet-title').textContent = edge.displayPriority === 1 ? '深层联系' : '直接联系';
        details.replaceChildren();
        if (edge.evidence) details.append(text('p', edge.evidence));
        details.append(...[edge.a, edge.b].map(id => assetRow(nodes[id], () => {
          closeDialog(sheet);
          select(id);
        })));
        openDialog(sheet);
      }
    },
  };

  function select(id, locate = false) {
    selected = id;
    view?.select(id, locate);
    element('selection').hidden = id === null;
    element('inspect').textContent = nodes[id]?.title ?? '';
    focus.hidden = id === center;
    percent.hidden = true;
  }

  function notice(message = '', again) {
    if (destroyed) return;
    clearTimeout(noticeTimer);
    element('notice').hidden = !message;
    element('note').textContent = message;
    element('again').hidden = !again;
    element('again').onclick = again ?? null;
    if (message) noticeTimer = setTimeout(() => notice(), again ? 6000 : 3000);
  }

  function busy(loading) {
    if (destroyed) return;
    if (loading) notice();
    element('stage').setAttribute('aria-busy', String(loading));
    more.disabled = loading;
    retry.disabled = loading;
  }

  function waiting(pending) {
    if (destroyed) return;
    open.disabled = pending;
    open.textContent = pending ? '等待返回…' : openLabel;
  }

  function snapshot() {
    return { camera: view?.snapshot(), selectedId: nodes[selected]?.assetId };
  }

  function reset(hasGraph, local = false) {
    view?.destroy();
    view = null;
    nodes = [];
    center = null;
    select(null);
    notice();
    closeDialog(finder);
    closeDialog(sheet);
    clearTimeout(tooltipTimer);
    query.value = '';
    results.replaceChildren();
    details.replaceChildren();
    element('matches').textContent = '';
    element('scope').textContent = '概览';
    element('stats').textContent = '';
    element('legend').hidden = true;
    events.play(false, true);
    element('all').hidden = !local || !onOverview;
    const title = local ? '关联资产' : '知识图谱';
    header.querySelector('h1').textContent = title;
    onTitleChange?.(title);
    header.querySelector('.summary').hidden = !hasGraph;
    footer.hidden = !hasGraph;
    canvas.hidden = play.hidden = element('search').hidden = !hasGraph;
    status.hidden = hasGraph;
    retry.onclick = null;
  }

  function error(message, action, label = '重试') {
    if (destroyed) return;
    cachedLayout = null;
    reset(false);
    element('message').textContent = message;
    retry.hidden = !action;
    retry.textContent = label;
    retry.onclick = action ?? null;
  }

  function present(page, focusAssetId = null, saved) {
    if (destroyed) return;
    if (!page.nodes.length) {
      const nextPage = page.hasMore && onMore;
      error('还没有资产', nextPage ? onMore : onRefresh, nextPage ? '下一页' : '刷新');
      return;
    }
    const graph = buildGraph(page);
    const nextCenter = focusAssetId === null ? null : graph.nodes.findIndex(node => node.assetId === focusAssetId);
    if (nextCenter === -1) {
      error('资产已不可见', onOverview, '返回概览');
      return;
    }
    const overview = nextCenter === null ? createOverviewLayout(graph, cachedLayout) : null;
    if (overview) cachedLayout = overview.snapshot;
    reset(true, nextCenter !== null);
    nodes = graph.nodes;
    center = nextCenter;
    element('scope').textContent = nodes[center]?.title ?? '概览';
    element('legend').hidden = !graph.edges.some(edge => edge.displayPriority === 1 && (center === null || edge.a === center || edge.b === center));
    element('partial').hidden = !(page.nodesTruncated || page.edgesTruncated);
    more.hidden = !page.hasMore || !onMore;
    more.textContent = center !== null ? '更多关联' : '下一页';
    const excerpts = nodes.some(node => node.excerpt);
    const searchLabel = excerpts ? '搜索资产标题或摘录' : '搜索当前图谱的资产标题';
    query.placeholder = searchLabel;
    query.setAttribute('aria-label', searchLabel);
    view = createCanvas(canvas, graph, events, center, saved?.camera, overview?.layout);
    const id = nodes.findIndex(node => node.assetId === saved?.selectedId);
    if (view.nodes.some(point => point.id === id)) select(id);
  }

  function find() {
    const term = query.value.trim().toLowerCase();
    const matches = document.createDocumentFragment();
    const visible = new Set(view.nodes.map(({ id }) => id));
    let count = 0;
    for (const [id, node] of nodes.entries()) {
      if (!visible.has(id)) continue;
      const excerpt = node.excerpt ?? '';
      const position = excerpt.toLowerCase().indexOf(term);
      if (position === -1 && !node.title.toLowerCase().includes(term)) continue;
      const snippet = position > 8 ? '…' + excerpt.slice(position - 8) : excerpt;
      matches.append(assetRow(node, () => {
        closeDialog(finder);
        select(id, true);
      }, snippet));
      count++;
    }
    element('matches').textContent = count ? '当前图谱 · ' + count + ' 份资产' : '当前图谱中没有匹配的资产';
    results.replaceChildren(matches);
    results.scrollTop = 0;
  }

  element('search').onclick = () => {
    view.finish();
    query.value = '';
    openDialog(finder);
    query.focus();
    find();
  };
  query.oninput = find;
  query.onkeydown = e => {
    if (e.key === 'Enter' && !e.isComposing) results.firstElementChild?.click();
  };
  element('cancel').onclick = () => closeDialog(finder);
  element('close').onclick = () => closeDialog(sheet);
  if (!modal) {
    overlay.onclick = () => closeDialog(sheet.open ? sheet : finder);
    root.onkeydown = e => {
      if (e.key !== 'Escape' || (!sheet.open && !finder.open)) return;
      e.preventDefault();
      e.stopPropagation();
      closeDialog(sheet.open ? sheet : finder);
    };
  }
  for (const dialog of [sheet, finder]) {
    dialog.onclose = () => setOverlay(sheet.open || finder.open);
    dialog.onclick = e => {
      const box = dialog.getBoundingClientRect();
      if (e.target === dialog && (e.clientY < box.top || e.clientY > box.bottom ||
          e.clientX < box.left || e.clientX > box.right)) closeDialog(dialog);
    };
  }

  more.onclick = onMore ?? null;
  element('refresh').onclick = onRefresh ?? null;
  element('clear').onclick = () => select(null);
  focus.onclick = () => {
    if (selected !== null) onFocus?.(nodes[selected].assetId);
  };
  open.onclick = () => {
    const asset = nodes[selected];
    if (!asset) return;
    if (onAssetOpen) onAssetOpen(asset.assetId);
    else {
      element('sheet-title').textContent = '资产详情';
      details.replaceChildren(text('h2', asset.title));
      if (asset.excerpt) details.append(text('p', asset.excerpt));
      openDialog(sheet);
    }
  };
  element('fit').onclick = () => { select(null); view.fit(); };
  element('plus').onclick = () => view.change(1.3);
  element('minus').onclick = () => view.change(1 / 1.3);
  slider.oninput = () => view.slider(slider.valueAsNumber);
  play.onclick = () => { select(null); view.toggle(); };
  element('all').onclick = onOverview ?? null;
  if (!appNavigation && onBack) {
    back.onclick = () => {
      if (selected !== null) select(null);
      else if (center !== null) onOverview?.();
      else onBack();
    };
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    resolveReady(false);
    clearTimeout(noticeTimer);
    clearTimeout(tooltipTimer);
    stylesheet.removeEventListener('load', showContent);
    stylesheet.removeEventListener('error', showContent);
    closeDialog(finder);
    closeDialog(sheet);
    view?.destroy();
    view = null;
    cachedLayout = null;
    nodes = [];
    host.remove();
    shadow.replaceChildren();
  }

  stylesheet.addEventListener('load', showContent);
  stylesheet.addEventListener('error', showContent);
  container.append(host);
  if (stylesheet.sheet) showContent();
  return { present, snapshot, busy, waiting, notice, error, destroy, ready, backButton: back, simulationButton };
}
