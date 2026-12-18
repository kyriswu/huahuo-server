import './page.css';
import template from './page.html?raw';
import { makeDemo } from './model.js';
import { createCanvas } from './canvas.js';

const { document, history, location, clearTimeout, setTimeout } = globalThis;
const element = id => document.getElementById(id);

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

export function renderGraph() {
  document.body.innerHTML = template;
  const graph = makeDemo();
  const { nodes, neighbors } = graph;
  const play = element('play'), slider = element('zoom'), percent = element('percent');
  const finder = element('finder'), query = element('query'), results = element('results');
  const sheet = element('sheet'), details = element('details');
  let focus = null, selected = null, tooltipTimer;
  const trail = [];

  const view = createCanvas(element('graph'), graph, {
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
      if (point || edge) {
        view.finish();
        select(null);
        showDetails(point ? point.id : edge);
      } else select(null);
    },
  });

  function select(id) {
    selected = id;
    view.select(id, id !== null);
    element('selection').hidden = id === null;
    element('inspect').textContent = nodes[id]?.title ?? '';
    element('focus').hidden = id === focus;
  }

  function showGraph(id) {
    if (sheet.open) sheet.close();
    focus = id;
    select(null);
    view.show(id);
    element('scope').textContent = nodes[id]?.title ?? '全图';
    element('all').hidden = id === null;
  }

  function showDetails(item) {
    if (!sheet.open) trail.length = 0;
    trail.push(item);
    element('previous').hidden = trail.length === 1;
    const isAsset = typeof item === 'number';
    element('kind').textContent = isAsset ? '资产详情' : '关联详情';
    const title = text('h2', isAsset ? nodes[item].title : '直接关联');
    title.id = 'sheet-title';
    details.replaceChildren(title);
    const row = id => assetRow(nodes[id], () => showDetails(id));
    if (isAsset) {
      details.append(text('p', nodes[item].excerpt));
      const button = text('button', item === focus ? '看全图' : '只看关联');
      button.className = 'primary';
      button.onclick = () => showGraph(item === focus ? null : item);
      details.append(button);
      const related = neighbors[item];
      details.append(text('h3', related.length ? '关联资产 · ' + related.length : '暂无关联资产'));
      for (const id of related) details.append(row(id));
    } else {
      if (item.evidence) details.append(text('h3', '为什么相关'), text('p', item.evidence));
      details.append(row(item.a), row(item.b));
    }
    details.scrollTop = 0;
    if (!sheet.open) sheet.showModal();
  }

  function previous() {
    if (trail.length > 1) {
      trail.pop();
      showDetails(trail.pop());
    } else sheet.close();
  }

  function find() {
    const term = query.value.trim().toLowerCase();
    const matches = document.createDocumentFragment();
    let count = 0;
    for (const { id } of view.nodes) {
      const node = nodes[id];
      const pos = node.excerpt.toLowerCase().indexOf(term);
      if (pos === -1 && !node.title.toLowerCase().includes(term)) continue;
      const snippet = pos > 8 ? '…' + node.excerpt.slice(pos - 8) : node.excerpt;
      matches.append(assetRow(node, () => {
        finder.close();
        select(id);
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
    finder.showModal();
    query.focus();
    find();
  };
  query.oninput = find;
  query.onkeydown = e => {
    if (e.key === 'Enter' && !e.isComposing) results.firstElementChild?.click();
  };
  element('cancel').onclick = () => finder.close();
  element('previous').onclick = previous;
  element('close').onclick = () => sheet.close();
  sheet.oncancel = e => { e.preventDefault(); previous(); };
  for (const dialog of [sheet, finder]) {
    dialog.onclick = e => {
      const box = dialog.getBoundingClientRect();
      if (e.target === dialog && (e.clientY < box.top || e.clientY > box.bottom ||
          e.clientX < box.left || e.clientX > box.right)) dialog.close();
    };
  }

  element('all').onclick = () => showGraph(null);
  element('clear').onclick = () => select(null);
  element('inspect').onclick = () => showDetails(selected);
  element('focus').onclick = () => showGraph(selected);
  element('fit').onclick = () => { select(null); view.fit(); };
  element('plus').onclick = () => view.change(1.3);
  element('minus').onclick = () => view.change(1 / 1.3);
  slider.oninput = () => view.slider(slider.valueAsNumber);
  play.onclick = () => { select(null); view.toggle(); };
  element('back').onclick = () => {
    if (selected !== null) select(null);
    else if (focus !== null) showGraph(null);
    else if (history.length > 1) history.back();
    else location.assign('/');
  };
}
