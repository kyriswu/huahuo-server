import './page.css';
import template from './page.html?raw';
import { createAppBridge } from '../app-bridge.js';
import { createGraphApi } from './api.js';
import { createGraphSession } from './session.js';
import { createGraphNavigation } from './navigation.js';
import { buildGraph } from './model.js';
import { createCanvas } from './canvas.js';

const { document, location, clearTimeout, setTimeout } = globalThis;
const element = id => document.getElementById(id);

function assetRow(asset, open) {
  const row = document.createElement('button');
  row.className = 'row';
  const copy = document.createElement('span');
  copy.className = 'copy';
  copy.textContent = asset.title;
  row.append(copy);
  row.onclick = open;
  return row;
}

export async function renderGraph() {
  let mock;
  if (import.meta.env.DEV) {
    const mode = new globalThis.URLSearchParams(location.search).get('mock');
    if (mode && mode !== '0' && mode !== 'false') {
      const { installMock } = await import('./mock.js');
      mock = installMock(mode, () => {
        dispose();
        mock.showHome();
      });
    }
  }

  document.body.innerHTML = template;
  const bridge = createAppBridge();
  const api = createGraphApi({ callApp: bridge.callApp, fetch: mock?.fetch });
  const session = createGraphSession(api, bridge, { present, snapshot, busy, waiting, notice, error });
  const play = element('play'), slider = element('zoom'), percent = element('percent');
  const finder = element('finder'), query = element('query'), results = element('results');
  const sheet = element('sheet'), details = element('details'), more = element('more');
  const open = element('open'), focus = element('focus'), back = element('back');
  const canvas = element('graph'), status = element('status'), retry = element('retry');
  let view, nodes = [], center = null, selected = null, tooltipTimer, noticeTimer;
  const navigation = createGraphNavigation(bridge, back, notice);
  element('simulation').hidden = !mock;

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
        details.replaceChildren(...[edge.a, edge.b].map(id => assetRow(nodes[id], () => {
          sheet.close();
          select(id);
        })));
        sheet.showModal();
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
    clearTimeout(noticeTimer);
    element('notice').hidden = !message;
    element('note').textContent = message;
    element('again').hidden = !again;
    element('again').onclick = again ?? null;
    if (message) noticeTimer = setTimeout(() => notice(), again ? 6000 : 3000);
  }

  function busy(loading) {
    if (loading) notice();
    element('stage').setAttribute('aria-busy', String(loading));
    more.disabled = loading;
    retry.disabled = loading;
  }

  function waiting(pending) {
    open.disabled = pending;
    open.textContent = pending ? '等待返回…' : '打开原件';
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
    finder.close();
    sheet.close();
    query.value = '';
    results.replaceChildren();
    details.replaceChildren();
    element('matches').textContent = '';
    element('scope').textContent = '概览';
    element('stats').textContent = '';
    events.play(false, true);
    element('all').hidden = !local;
    const title = local ? '直接关联' : '知识图谱';
    document.querySelector('#atlas .toolbar h1').textContent = title;
    navigation.setTitle(title);
    document.querySelector('#atlas .summary').hidden = !hasGraph;
    document.querySelector('#atlas footer').hidden = !hasGraph;
    canvas.hidden = play.hidden = element('search').hidden = !hasGraph;
    status.hidden = hasGraph;
    retry.onclick = null;
  }

  function error(message, action, label = '重试') {
    reset(false);
    element('message').textContent = message;
    retry.hidden = !action;
    retry.textContent = label;
    retry.onclick = action ?? null;
  }

  function present(page, focusAssetId, saved) {
    if (!page.nodes.length) {
      error('还没有资产', page.hasMore ? session.more : session.refresh, page.hasMore ? '下一页' : '刷新');
      return;
    }
    reset(true, !!focusAssetId);
    // 与 App 相同，先按照创建时间回放，同一时刻用稳定的资产 ID 排序。
    nodes = [...page.nodes].sort((a, b) =>
      Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.assetId.localeCompare(b.assetId));
    const indexOf = assetId => nodes.findIndex(node => node.assetId === assetId);
    center = focusAssetId ? indexOf(focusAssetId) : null;
    element('scope').textContent = nodes[center]?.title ?? '概览';
    element('partial').hidden = !(page.nodesTruncated || page.edgesTruncated);
    more.hidden = !page.hasMore;
    more.textContent = focusAssetId ? '更多关联' : '下一页';
    const graph = buildGraph({ nodes, edges: page.edges });
    view = createCanvas(canvas, graph, events, center, saved?.camera);
    const id = indexOf(saved?.selectedId);
    if (id !== -1) select(id);
  }

  function find() {
    const term = query.value.trim().toLowerCase();
    const matches = document.createDocumentFragment();
    let count = 0;
    for (const [id, node] of nodes.entries()) {
      if (!node.title.toLowerCase().includes(term)) continue;
      matches.append(assetRow(node, () => {
        finder.close();
        select(id, true);
      }));
      count++;
    }
    element('matches').textContent = count ? '当前图谱 · ' + count + ' 份资产' : '当前图谱中没有匹配的资产';
    results.replaceChildren(matches);
    results.scrollTop = 0;
  }

  element('search').onclick = () => {
    view.finish();
    query.value = '';
    finder.showModal();
    query.focus();
    find();
  };
  query.oninput = find;
  query.onkeydown = e => {
    if (e.key === 'Enter' && !e.isComposing) results.firstElementChild?.click();
  };
  element('cancel').onclick = () => finder.close();
  element('close').onclick = () => sheet.close();
  for (const dialog of [sheet, finder]) {
    dialog.onclick = e => {
      const box = dialog.getBoundingClientRect();
      if (e.target === dialog && (e.clientY < box.top || e.clientY > box.bottom ||
          e.clientX < box.left || e.clientX > box.right)) dialog.close();
    };
  }
  more.onclick = session.more;
  element('refresh').onclick = session.refresh;
  element('clear').onclick = () => select(null);
  focus.onclick = () => session.focus(nodes[selected]?.assetId);
  open.onclick = () => session.open(nodes[selected]?.assetId);
  element('fit').onclick = () => { select(null); view.fit(); };
  element('plus').onclick = () => view.change(1.3);
  element('minus').onclick = () => view.change(1 / 1.3);
  slider.oninput = () => view.slider(slider.valueAsNumber);
  play.onclick = () => { select(null); view.toggle(); };
  element('all').onclick = () => session.back();

  function dispose() {
    globalThis.removeEventListener('pagehide', dispose);
    navigation.dispose();
    session.dispose();
    mock?.dispose();
    reset(false);
    clearTimeout(tooltipTimer);
    document.body.replaceChildren();
  }
  globalThis.addEventListener('pagehide', dispose, { once: true });
  // 从浏览器往返缓存恢复也应重新核对当前账号。
  globalThis.addEventListener('pageshow', event => {
    if (event.persisted) location.reload();
  });
  mock?.bindNavigation(navigation.setVisible);
  void navigation.setVisible(false);
  navigation.setTitle('知识图谱');
  await session.refresh();
}
