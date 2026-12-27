const number = new Intl.NumberFormat('zh-CN');
const kinds = new Map([['creative','笔记'], ['audio','音频'], ['link','链接'], ['image','图片'], ['file','文件']]);
const date = new Intl.DateTimeFormat('zh-CN', { year:'numeric', month:'numeric', day:'numeric' });

function secondary(asset) {
  if (asset.excerpt) return asset.excerpt;
  const time = Date.parse(asset.createdAt);
  return [kinds.get(asset.kind), Number.isFinite(time) && date.format(time)].filter(Boolean).join(' · ');
}

export function createRelatedList(element, assetRow, select, onMore) {
  const pull = element('pull'), count = element('count'), related = element('related');
  const rows = element('relations'), more = element('load-more'), subtotal = element('subtotal');
  const label = element('toggle-label'), expand = label.parentElement;
  let page, ids, lastRow, scrollTop = 0, start, dragged = false, standby = '加载更多';

  function updateTotal(data) {
    page = data.extraIds?.length ? {...data,hasMore:true} : data;
    const value = data.relatedAssetCount;
    const loaded = ids.length;
    const partial = page.hasMore || page.edgesTruncated || page.nodesTruncated;
    const available = value >= loaded && (!page.hasMore || value > loaded);
    const total = available ? value : partial ? null : loaded;
    related.style.setProperty('--row-count',String(Math.min(4,total ?? loaded)));
    const digit = count.ownerDocument.createElement('strong');
    digit.textContent = number.format(total ?? loaded);
    count.replaceChildren(total === null ? '已加载 ' : '共 ', digit, ' 份关联资产');
    subtotal.hidden = page.hasMore || !available || loaded === total;
    subtotal.textContent = subtotal.hidden ? '' : '当前可查看 ' + number.format(loaded) + ' 份';
    if (!loaded && !partial) count.textContent = '暂无关联资产';
    pull.disabled = !loaded && !page.hasMore;
    expand.hidden = pull.disabled;
    more.hidden = !page.hasMore || !onMore;
    standby = available ? '加载更多（已显示 ' + number.format(loaded) + ' 份）' : '加载更多';
    if (!more.disabled) more.textContent = standby;
  }

  function setExpanded(open) {
    if (!open && !related.hidden) scrollTop = related.scrollTop;
    related.hidden = !open;
    pull.setAttribute('aria-expanded', String(open));
    label.textContent = open ? '收起' : '展开列表';
    if (open) related.scrollTop = scrollTop;
  }

  function toggle(open) {
    if (open === !related.hidden || pull.disabled) return;
    lastRow = null;
    if (open) select(null);
    setExpanded(open);
    if (open && !more.hidden && !more.disabled) onMore();
  }

  pull.onpointerdown = event => {
    if (event.button || !event.isPrimary) return;
    dragged = false;
    start = event.clientY;
    pull.setPointerCapture(event.pointerId);
  };
  pull.onpointerup = event => {
    if (!event.isPrimary || start == null) return;
    dragged = Math.abs(event.clientY - start) > 16;
    if (dragged) toggle(event.clientY < start);
    start = null;
  };
  pull.onpointercancel = () => { start = null; };
  pull.onclick = event => {
    if (!dragged || !event.detail) toggle(related.hidden);
    dragged = false;
  };
  more.onclick = onMore ?? null;

  return {
    updateTotal, listOpen: () => !!page && !related.hidden,
    busy(loading) {
      more.disabled = loading;
      more.textContent = loading ? '正在加载更多…' : standby;
    },
    show(data, graph, center, saved, append = false) {
      const startAt = append ? ids.length : 0;
      ids = graph.neighbors[center];
      pull.hidden = false;
      updateTotal(data);
      const items = rows.ownerDocument.createDocumentFragment();
      for (const id of ids.slice(startAt)) {
        const asset = graph.nodes[id];
        const row = assetRow(asset, () => {
          lastRow = row;
          select(id, true);
          element('clear').focus({preventScroll:true});
        }, secondary(asset));
        items.append(row);
      }
      rows.append(items);
      if (append) return;
      scrollTop = saved?.scrollTop ?? 0;
      setExpanded(Boolean(saved?.expanded && !pull.disabled));
    },
    selected(id) {
      if (!page || id === null) return;
      if (lastRow && related.hidden) lastRow = null;
      setExpanded(false);
    },
    clear() {
      select(null);
      if (!lastRow) return;
      setExpanded(true);
      lastRow.focus({preventScroll:true});
      lastRow = null;
    },
    snapshot() {
      if (page) return { expanded: !related.hidden, scrollTop: related.hidden ? scrollTop : related.scrollTop };
    },
    reset() {
      page = ids = lastRow = null;
      pull.hidden = related.hidden = true;
      rows.replaceChildren();
    },
  };
}
