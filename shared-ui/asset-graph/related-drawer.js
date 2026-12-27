const numbers = new Intl.NumberFormat('zh-CN');
const kinds = { creative:'笔记', audio:'音频', link:'链接', image:'图片', file:'文件' };

export function createRelatedDrawer(element, assetRow, openAsset, onMore) {
  const drawer = element('asset-drawer'), count = element('drawer-count'), source = element('drawer-source');
  const list = element('drawer-list'), rows = element('drawer-rows'), more = element('drawer-more');
  const message = element('drawer-status'), retry = element('drawer-retry');
  let loaded = 0;

  function notice(value = '', action) {
    message.textContent = value;
    message.hidden = !value;
    retry.hidden = !action;
    retry.onclick = action ?? null;
  }

  function clear() {
    loaded = 0;
    rows.replaceChildren();
    source.textContent = count.textContent = '';
    notice();
  }

  function begin(title, total) {
    clear();
    list.scrollTop = 0;
    source.textContent = title;
    count.textContent = total == null ? '' : '共 ' + numbers.format(total) + ' 份';
    // 为首屏预留列表高度，慢网络返回数据时抽屉不会突然长高。
    const expected = total ?? 6;
    drawer.style.setProperty('--drawer-rows-height', Math.max(1, Math.min(expected, 7)) * 70 + 'px');
    more.hidden = true;
    notice('正在加载…');
  }

  function busy(value) {
    list.setAttribute('aria-busy',String(value));
    more.disabled = retry.disabled = value;
    more.textContent = value ? '加载中…' : '加载更多';
  }

  function updateTotal(page) {
    const hasMore = page.hasMore || Boolean(page.extraIds?.length);
    const partial = hasMore || page.edgesTruncated || page.nodesTruncated;
    const total = page.relatedAssetCount ?? (partial ? null : loaded);
    count.textContent = total == null ? '已加载 ' + numbers.format(loaded) + ' 份' : '共 ' + numbers.format(total) + ' 份';
    more.hidden = !hasMore;
    if (!hasMore && loaded < total) notice('当前可查看 ' + numbers.format(loaded) + ' 份');
    else if (total === 0) notice('暂无关联资产');
    else notice();
    return total;
  }

  function show(page, center, saved) {
    const byId = new Map(page.nodes.map(asset => [asset.assetId, asset]));
    source.textContent = byId.get(center)?.title ?? source.textContent;
    if (!saved?.append) {
      rows.replaceChildren();
      loaded = 0;
    }
    const fragment = rows.ownerDocument.createDocumentFragment();
    for (const edge of page.edges.slice(loaded)) {
      const id = edge.sourceId === center ? edge.targetId : edge.sourceId;
      const asset = byId.get(id);
      const row = assetRow(asset, () => openAsset(asset), asset.excerpt || kinds[asset.kind]);
      fragment.append(row);
    }
    rows.append(fragment);
    loaded = page.edges.length;
    if (saved?.drawer) list.scrollTop = saved.drawer.scrollTop;
    return updateTotal(page);
  }

  more.onclick = onMore;
  list.onscroll = () => {
    if (drawer.hasAttribute('open') && !more.hidden && !more.disabled && retry.hidden &&
        list.scrollTop > 0 && list.scrollHeight-list.clientHeight-list.scrollTop < 64) onMore?.();
  };
  function snapshot() {
    if (drawer.hasAttribute('open')) return { scrollTop:list.scrollTop, loaded };
  }
  return { begin, clear, busy, show, updateTotal, notice, snapshot };
}
