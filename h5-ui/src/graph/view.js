import template from './component.html?raw';
import stylesheetUrl from './component.css?url';
import { buildGraph } from './model.js';
import { compactGraph, sameGraph } from './topology.js';
import { createFocusCanvas } from './focus-canvas.js';
import { createRelatedDrawer } from './related-drawer.js';
import { createRelatedList } from './related-list.js';
import { createSearchViewport } from './search-viewport.js';
import { createOverviewLayout } from './layout.js';
import { createLargeCanvas, prepareLayout, smallTopology } from './large-canvas.js';
import { createFlatCanvas } from './flat-canvas.js';
import { completeFlatLayout, prepareFlatLayout } from './flat-layout.js';

const { document, clearTimeout, setTimeout } = globalThis;
const numbers = new Intl.NumberFormat('zh-CN');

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

function supportsDrawing(canvas) {
  try {
    return Boolean(globalThis.ResizeObserver && canvas.getContext?.('2d'));
  } catch {
    return false;
  }
}

// H5 与普通网页共用展示层。加载、分页和打开资产由宿主提供。
export function createAssetGraphView(container, {
  modal = false, appNavigation = false, simulation = false, initialLayout,
  onBack, onFocus, onOverview, onMore, onRefresh, onAssetOpen, onTitleChange, onSearch, onMetadata, onFlatTopology,
  onProjectionChange,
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
  // dialog 自动聚焦关闭键。触屏不显示键盘焦点圈，键盘操作仍保留。
  root.addEventListener('pointerdown', () => root.classList.add('touch'), true);
  root.addEventListener('keydown', () => root.classList.remove('touch'), true);
  shadow.append(stylesheet, root);

  const element = id => root.querySelector('#' + id);
  const slider = element('zoom'), percent = element('percent');
  const finder = element('finder'), query = element('query'), results = element('results');
  if (appNavigation) {
    root.querySelector('.toolbar').classList.add('page-nav');
    finder.querySelector('.query').classList.add('page-nav');
    // 页面文字属于按钮或展示信息，长按不应进入浏览器的选择和菜单模式。
    // 搜索框保留系统输入法的选择、复制和粘贴。
    const preventStaticMenu = event => {
      if (event.target!==query) event.preventDefault();
    };
    root.addEventListener('contextmenu',preventStaticMenu);
    root.addEventListener('selectstart',preventStaticMenu);
  }
  const nativeDialogs = modal && typeof finder.showModal === 'function';
  const sheet = element('sheet'), details = element('details'), more = element('more');
  const open = element('open'), focus = element('focus'), back = element('back');
  const canvas = element('graph'), status = element('status'), retry = element('retry');
  const stage = element('stage');
  const catalog = element('catalog');
  let canDraw = supportsDrawing(canvas);
  if (appNavigation) {
    stage.classList.add('preparing');
    canvas.hidden = true;
  }
  const selection = element('selection'), fit = element('fit'), guide = element('guide');
  const reveal = element('reveal'), browseButton = element('browse'), browseExit = element('browse-exit');
  const projection = element('projection'), plane = element('plane'), globe = element('globe');
  const growth = element('growth');
  let preferFlat = false, switchTo, cancelFlat;
  const preparedFlats = new WeakMap();
  const removed = new Set();
  function showProjection(flat) {
    root.classList.toggle('planar', flat);
    onProjectionChange?.(flat);
    plane.setAttribute('aria-pressed', String(flat));
    globe.setAttribute('aria-pressed', String(!flat));
    growth.hidden = !flat;
    browseButton.hidden = flat;
  }
  plane.onclick = () => switchTo?.(true);
  globe.onclick = () => switchTo?.(false);
  growth.onclick = () => {
    select(null);
    view?.toggleGrowth?.();
  };
  const preference = 'huahuo.graph.titles';
  let titlesVisible = true;
  try { titlesVisible = globalThis.localStorage?.getItem(preference)!=='off'; }
  catch { /* 受限 WebView 仍允许在本次打开期间切换。 */ }
  reveal.setAttribute('aria-pressed',String(titlesVisible));
  let exploration = null, browseAvailable = false, awayFromHome = false;
  function updateFit() {
    const distant = !guide.hidden;
    fit.hidden = exploration==='browse' || (selected!==null ? !distant : !awayFromHome || Boolean(offPageResult));
    fit.classList.toggle('distant',distant);
    const label = distant ? '回到选中点' : '回到全景';
    fit.setAttribute('aria-label',label);
    fit.lastElementChild.textContent=label;
  }
  function setExploration(mode, loading = false) {
    exploration=mode;
    browseButton.classList.toggle('playing',mode==='browse');
    browseButton.disabled=!browseAvailable || loading;
    const label = loading ? '寻找中' : mode==='browse' ? '下一条' : '翻一翻';
    element('browse-label').textContent=label;
    browseButton.setAttribute('aria-label',mode==='browse' && !loading ? '浏览下一条资产' : label);
    browseExit.hidden=mode!=='browse';
    updateFit();
  }
  const overlay = element('overlay');
  const header = root.querySelector('header'), footer = root.querySelector('footer');
  const controls = [header, projection, element('stage'), element('dock'), footer];
  const info = element('info'), stats = element('stats'), title = element('title');
  const related = createRelatedList(element, assetRow, select, onMore);
  const drawer = element('asset-drawer');
  const relatedDrawer = createRelatedDrawer(element, assetRow, openAsset, onMore);
  const recenter = element('recenter');
  const openLabel = appNavigation ? '打开原件' : onAssetOpen ? '打开资产' : '查看详情';
  let view, cachedLayout = initialLayout, nodes = [], center = null, selected = null;
  let offPageResult = null, selectedCount = null;
  let cancelLayout, enteredSphere = false;
  let tooltipTimer, noticeTimer, refreshTimer, destroyed = false;
  let largeTopology=null,metadata=null,assetIndex=null,metadataRequest=null,searchRequest=null,searchTimer=null;
  let pending=new Map();
  function nodeAt(id){
    if(id===null||id===undefined)return undefined;
    if(largeTopology){const assetId=largeTopology.ids[id];return assetId===undefined?undefined:metadata.get(assetId);}
    return nodes[id];
  }
  function rememberAsset(asset){
    metadata.delete(asset.assetId);
    metadata.set(asset.assetId,asset);
    if(metadata.size>2000){
      const current=selected===null?null:largeTopology.ids[selected];
      for(const key of metadata.keys()){
        if(key!==current){metadata.delete(key);break;}
      }
    }
  }
  async function fetchMetadata(ids){
    if(!largeTopology||!onMetadata)return true;
    const topology=largeTopology, signal=metadataRequest.signal;
    const wanted=[...new Set(ids)].filter(id=>!metadata.has(id)).slice(0,100);
    const waits=new Set(wanted.map(id=>pending.get(id)).filter(Boolean));
    const keys=wanted.filter(id=>!pending.has(id));
    if(keys.length){
      // 球面标题、逐条浏览和普通选点共享正在读取的元数据，避免一份资产并发请求多次。
      const task=Promise.resolve().then(()=>onMetadata(keys,signal)).then(rows=>{
        if(signal.aborted||topology!==largeTopology)return false;
        const received=new Set(rows.map(node=>node.assetId));
        rows.forEach(rememberAsset);
        for(const id of keys)if(!received.has(id)){
          const index=assetIndex.get(id);
          if(index!==undefined){ removed.add(index); view?.remove(index); }
          if(selected===index)select(null);
        }
        if(selected!==null){element('inspect').textContent=nodeAt(selected)?.title??'';open.disabled=!nodeAt(selected);}
        view?.redraw();
        return true;
      }).catch(error=>{
        if(!signal.aborted&&['AUTH_REQUIRED','AUTH_SESSION_REPLACED','FORBIDDEN','ASSET_GRAPH_DISABLED'].includes(error.message))
          showGraphError('知识图谱暂时不可用',onRefresh);
        return false;
      }).finally(()=>{
        if(!signal.aborted && topology===largeTopology)keys.forEach(id=>pending.delete(id));
      });
      keys.forEach(id=>pending.set(id,task));
      waits.add(task);
    }
    return (await Promise.all(waits)).every(Boolean);
  }
  function showGraphError(message,retryAction){error(message,retryAction);}
  let resolveReady;
  const ready = new Promise(resolve => { resolveReady = resolve; });

  back.hidden = !appNavigation && !onBack;
  const simulationButton = element('simulation');
  simulationButton.hidden = !simulation;
  const refreshButton = element('refresh');
  open.textContent = openLabel;

  function showStats(visible) {
    stats.hidden = !visible;
    info.setAttribute('aria-expanded', String(visible));
  }
  info.onclick = () => showStats(stats.hidden);
  // 关闭面板的轻点不穿透到星点上，拖动仍由同一次手势接管。
  let dismissTap = false;
  root.addEventListener('pointerdown', event => {
    dismissTap = !stats.hidden && event.target === canvas;
    if (!stats.hidden && !stats.contains(event.target) && !info.contains(event.target) && !back.contains(event.target)) showStats(false);
  }, true);
  root.addEventListener('click', event => {
    if (dismissTap && event.target === canvas) {
      dismissTap = false;
      event.stopPropagation();
    } else if (!stats.hidden && back.contains(event.target)) {
      showStats(false);
      event.stopPropagation();
    } else if (!stats.hidden && !info.contains(event.target) && !stats.contains(event.target)) showStats(false);
  }, true);
  root.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !stats.hidden) {
      event.preventDefault();
      event.stopPropagation();
      showStats(false);
      info.focus({preventScroll:true});
    }
  });
  canvas.addEventListener('wheel', () => showStats(false), {passive:true});

  function showContent(event) {
    stylesheet.removeEventListener('load', showContent);
    stylesheet.removeEventListener('error', showContent);
    if (appNavigation && event?.type === 'error') {
      resolveReady(false);
      return;
    }
    root.hidden = false;
    resolveReady(true);
    view?.resize();
  }

  function setOverlay(visible) {
    if (nativeDialogs) return;
    overlay.hidden = !visible;
    for (const control of controls) control.inert = visible;
  }

  function dialogOpen() {
    return finder.hasAttribute('open') || sheet.hasAttribute('open') || drawer.hasAttribute('open');
  }

  const viewport = appNavigation ? globalThis.visualViewport : null;
  const searchViewport = appNavigation ? createSearchViewport(host, syncDialog) : null;
  const shouldSuspend = () => dialogOpen() || Boolean(searchViewport?.holding);
  function fitSearchToKeyboard() {
    if (!finder.hasAttribute('open')) return;
    const height = searchViewport?.visibleHeight ?? viewport?.height ?? globalThis.innerHeight;
    if (searchViewport?.holding && !nativeDialogs) {
      const available = Math.min(root.clientHeight, height+(viewport?.offsetTop??0)-root.getBoundingClientRect().top);
      finder.style.setProperty('--finder-height',Math.max(1,Math.floor(available))+'px');
    } else if (height < globalThis.innerHeight-2) {
      finder.style.setProperty('--finder-height',Math.max(1,Math.floor(height))+'px');
    } else {
      finder.style.removeProperty('--finder-height');
    }
  }
  function setVisibleHeight(height) {
    searchViewport?.setVisibleHeight(height);
    fitSearchToKeyboard();
  }
  viewport?.addEventListener('resize',fitSearchToKeyboard);
  if (appNavigation) globalThis.addEventListener('resize',fitSearchToKeyboard);
  function syncDialog() {
    if (destroyed) return;
    const searching = finder.hasAttribute('open');
    if (!searching) {
      searchViewport?.end();
      clearTimeout(searchTimer);
      searchRequest?.abort();
    }
    fitSearchToKeyboard();
    setOverlay(dialogOpen());
    view?.setSuspended?.(shouldSuspend());
  }

  function openDialog(dialog) {
    showStats(false);
    if (dialog===finder) searchViewport?.begin();
    view?.setSuspended?.(true);
    if (nativeDialogs) dialog.showModal();
    else {
      if (dialog.show) dialog.show();
      else dialog.setAttribute('open','');
    }
    syncDialog();
  }

  function closeDialog(dialog) {
    if (dialog.open && dialog.close) dialog.close();
    else dialog.removeAttribute('open');
    if (dialog === drawer) relatedDrawer.clear();
    syncDialog();
  }

  const events = {
    selectEdges: !appNavigation,
    play(playing, done) {
      growth.classList.toggle('playing',playing);
      growth.lastElementChild.textContent = playing ? '暂停' : done ? '生长' : '继续';
      growth.setAttribute('aria-label',playing ? '暂停生长动画' : done ? '播放生长动画' : '继续生长动画');
    },
    landing(pending) {
      selection.classList.toggle('landing',pending);
    },
    selectionTop() {
      return selection.getBoundingClientRect().top - canvas.getBoundingClientRect().top;
    },
    indicate(position) {
      const hidden = !position;
      if (guide.hidden !== hidden) {
        guide.hidden = hidden;
        updateFit();
      }
      if (position) {
        const {x,y,angle} = position;
        guide.style.transform = `translate(${x-12}px,${y-27}px) rotate(${angle}rad)`;
      }
    },
    exploration: setExploration,
    exploreNotice: (message,retry) => notice(message,retry),
    browseAvailable(value) {
      browseAvailable=value;
      browseButton.disabled=!value;
    },
    homeChanged(away) {
      awayFromHome=away;
      updateFit();
    },
    stats({ count, links }) {
      element('asset-count').textContent = numbers.format(count);
      element('link-count').textContent = numbers.format(links);
      info.setAttribute('aria-label',element('partial').hidden ? '知识图谱，查看全图统计' : '知识图谱，查看当前局部统计');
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
    async tap(point, edge) {
      if (!edge || (!largeTopology && center === null)) select(point?.id ?? null);
      if(largeTopology&&edge){
        const activeTopology=largeTopology;
        await fetchMetadata([largeTopology.ids[edge.a],largeTopology.ids[edge.b]]);
        if(activeTopology!==largeTopology||!nodeAt(edge.a)||!nodeAt(edge.b))return;
      }
      if (edge) {
        element('sheet-title').textContent = '关联内容';
        details.replaceChildren();
        if (edge.evidence) details.append(text('p', edge.evidence));
        details.append(...[edge.a, edge.b].map(id => assetRow(nodeAt(id), () => {
          closeDialog(sheet);
          select(id);
        })));
        openDialog(sheet);
      }
    },
  };

  function select(id, locate = false, result = null) {
    showStats(false);
    events.landing(false);
    selected = id;
    offPageResult = result;
    related.selected(result?.assetId ?? id);
    selection.hidden = id === null && !result;
    events.indicate(null);
    updateFit();
    view?.select(id, locate);
    element('inspect').textContent = result?.title ?? nodeAt(id)?.title ?? (id!==null&&largeTopology?'加载中…':'');
    if(id!==null&&largeTopology){open.disabled=!nodeAt(id);void fetchMetadata([largeTopology.ids[id]]);}
    else open.disabled=false;
    focus.hidden = !result && id === center;
    // 局部页只能确定当前页的数量，不把它标成总数。
    const complete = center === null && element('partial').hidden && more.hidden;
    const count = id !== null && complete ? view?.associationCount(id) : null;
    setSelectionCount(count);
    percent.hidden = true;
  }

  function setSelectionCount(count) {
    selectedCount = count;
    const total = element('total');
    total.hidden = count == null;
    total.textContent = count == null ? '' : numbers.format(count);
    if (count == null) focus.removeAttribute('aria-label');
    else focus.setAttribute('aria-label', '关联资产，共 ' + total.textContent + ' 份');
  }

  function notice(message = '', again) {
    if (destroyed) return;
    clearTimeout(noticeTimer);
    element('notice').classList.remove('refreshed');
    if (drawer.hasAttribute('open') && message) {
      relatedDrawer.notice(message, again);
      return;
    }
    element('notice').hidden = !message;
    element('note').textContent = message;
    element('again').hidden = !again;
    element('again').onclick = again ?? null;
    if (message) noticeTimer = setTimeout(() => notice(), again ? 6000 : 3000);
  }

  function busy(loading, appending = false) {
    if (destroyed) return;
    if (loading) notice();
    if (loading && appNavigation && !view && !appending && !status.hidden) {
      stage.classList.add('preparing');
      element('message').textContent = '正在加载图谱…';
      retry.hidden = true;
    }
    element('stage').setAttribute('aria-busy', String(loading && !appending && !drawer.hasAttribute('open')));
    element('related').setAttribute('aria-busy', String(loading && appending));
    more.disabled = loading;
    related.busy(loading && appending);
    if (drawer.hasAttribute('open')) relatedDrawer.busy(loading);
    retry.disabled = loading;
  }

  function waiting(pending) {
    if (destroyed) return;
    open.disabled = pending;
    open.textContent = pending ? '等待返回…' : openLabel;
  }

  function snapshot() {
    return { camera: view?.snapshot(), drawer: relatedDrawer.snapshot(), related: related.snapshot(),
      selectedId: offPageResult?.assetId ?? (largeTopology&&selected!==null?largeTopology.ids[selected]:nodeAt(selected)?.assetId) };
  }

  function reset(hasGraph, local = false, keepSearch = false) {
    cancelFlat?.();
    switchTo = cancelFlat = null;
    projection.hidden = true;
    plane.removeAttribute('aria-busy');
    removed.clear();
    showProjection(false);
    stage.classList.remove('preparing', 'arriving');
    root.classList.remove('catalog');
    catalog.hidden = true;
    catalog.replaceChildren();
    view?.destroy();
    view = null;
    awayFromHome=browseAvailable=false;
    guide.hidden=true;
    setExploration(null);
    related.reset();
    recenter.hidden = true;
    root.classList.toggle('local', local);
    metadataRequest?.abort();
    largeTopology=metadata=assetIndex=metadataRequest=null;pending=new Map();
    nodes = [];
    center = null;
    select(null);
    notice();
    if (!keepSearch) {
      searchRequest?.abort();
      clearTimeout(searchTimer);
      closeDialog(finder);
      query.value = '';
      results.replaceChildren();
      element('matches').textContent = '';
    }
    closeDialog(sheet);
    clearTimeout(tooltipTimer);
    details.replaceChildren();
    element('all').hidden = !local || !onOverview;
    title.textContent = local ? '关联资产' : '知识图谱';
    info.hidden = !hasGraph || local;
    title.hidden = !info.hidden;
    onTitleChange?.(title.textContent);
    footer.hidden = !hasGraph || local;
    canvas.hidden = element('search').hidden = !hasGraph;
    refreshButton.hidden = !hasGraph || local || !onRefresh;
    status.hidden = hasGraph;
    retry.onclick = null;
  }

  function error(message, action, label = '重试') {
    if (destroyed) return;
    cancelLayout?.();
    cancelLayout=null;
    cachedLayout = null;
    if (drawer.hasAttribute('open')) closeDialog(drawer);
    reset(false);
    element('message').textContent = message;
    retry.hidden = !action;
    retry.textContent = label;
    retry.onclick = action ?? null;
  }

  // 首次进入时允许立即搜索，首批标题无需先构建一套二维布局。
  function prepareOverview(firstPage) {
    if (!stage.classList.contains('preparing')) return false;
    nodes = firstPage;
    element('search').hidden = !onSearch;
    element('partial').hidden = false;
    return true;
  }

  async function prepareRefresh(page,signal) {
    if (!canDraw || !page.nodes.length && !page.topology?.ids.length) return;
    const topology=page.topology;
    if (topology && !topology.layout && !sameGraph(topology,largeTopology)) {
      await new Promise((resolve,reject)=>{
        const stop=prepareLayout(topology,resolve,()=>reject(new Error('LAYOUT_FAILED')),{stable:true});
        signal.addEventListener('abort',()=>{ stop(); reject(signal.reason); },{once:true});
      });
    }
    if (signal.aborted || destroyed) return;
    // 换图前准备当前视图的坐标。刷新中旧图保持可操作，不闪回球面。
    const target = preferFlat && !topology ? compactGraph(page) : topology;
    if (preferFlat && !sameGraph(target,largeTopology)) {
      const layout = topology?.layout ?? smallTopology(page,createOverviewLayout(buildGraph(page),cachedLayout).layout.nodes).layout;
      await new Promise((resolve,reject) => {
        const stop = prepareFlatLayout(target,layout,model => {
          preparedFlats.set(topology ?? page,model);
          resolve();
        },reject);
        signal.addEventListener('abort',() => { stop(); reject(signal.reason); },{once:true});
      });
      if (signal.aborted || destroyed) return;
    }
    // 全景只带首屏标题。额外核对当前在看的少量资产，避免编辑原件后仍显示旧名。
    if (topology && onMetadata) {
      const ids=new Set([snapshot().selectedId,...(view?.titleIds?.() ?? [])]);
      const missing=[...ids].filter(id=>page.indexes.has(id) && !page.metadata.has(id));
      if (missing.length) {
        const rows=await onMetadata(missing,signal);
        for (const asset of rows) page.metadata.set(asset.assetId,asset);
      }
    }
    while (!destroyed && !signal.aborted && !shouldSuspend() && !document.hidden && view?.interacting) {
      await new Promise(resolve=>setTimeout(resolve,48));
    }
  }

  function present(page, focusAssetId = null, saved) {
    if (destroyed) return;
    cancelLayout?.();
    cancelLayout=null;
    if (focusAssetId !== null || !canDraw) return presentDetails(page,focusAssetId,saved);
    if (saved?.refresh && largeTopology && element('partial').hidden &&
        sameGraph(largeTopology,page.topology ?? compactGraph(page))) {
      // 结构相同就只更新标题，不重建画布、手势、光层或 WebGL 上下文。
      metadataRequest.abort();
      metadataRequest=new globalThis.AbortController();
      pending=new Map();
      for (const asset of page.metadata?.values() ?? page.nodes) rememberAsset(asset);
      if (page.topology) {
        page.topology=largeTopology;
        page.metadata=metadata;
      }
      if (selected!==null) element('inspect').textContent=nodeAt(selected)?.title ?? '加载中…';
      // 等待新快照期间用户可能切换了焦点，补回被取消的当前可见标题请求。
      const visible=view.titleIds();
      if (selected!==null) visible.push(largeTopology.ids[selected]);
      void fetchMetadata(visible);
      view.redraw();
      if (preferFlat) switchTo?.(true);
      return;
    }
    // 首屏完整或只拿到局部数据时都沿用相同的球面、镜头和手势。
    const partial = !page.topology && (page.nodesTruncated || page.edgesTruncated || page.hasMore);
    const preparedKey = page.topology ?? page;
    const prepared = preparedFlats.get(preparedKey);
    preparedFlats.delete(preparedKey);
    if (!page.topology && page.nodes.length) {
      const overview = createOverviewLayout(buildGraph(page), cachedLayout);
      cachedLayout = overview.snapshot;
      page = { ...page, topology:smallTopology(page, overview.layout.nodes) };
    }
    if(page.topology?.ids.length){
      const topology=page.topology;
      const indexes=page.indexes??new Map(topology.ids.map((id,index)=>[id,index]));
      // Worker 不可用时只计算已授权的这一页，数量明确标成局部。
      const local=()=>{
        const first = page.nodes.filter(node=>indexes.has(node.assetId));
        present({...page,topology:null,indexes:null,metadata:null,nodes:first,nodesTruncated:true},null,saved);
      };
      const samePage=saved?.refresh || stage.classList.contains('preparing') ||
        (center===null&&!largeTopology&&nodes.length===page.nodes.length&&
          nodes.every((node,i)=>node===page.nodes[i]&&indexes.has(node.assetId)));
      let positions;
      function show(layout){
        positions = layout;
        if(largeTopology===topology){view.setPositions(layout);return;}
        const restore=samePage&&!saved?.refresh&&!saved?.camera?.large?snapshot():saved;
        const showingStats = samePage && !stats.hidden;
        const result = samePage && !saved?.refresh && offPageResult;
        reset(true,false,samePage&&finder.hasAttribute('open'));
        largeTopology=topology;
        metadata=page.metadata??new Map(page.nodes.map(node=>[node.assetId,node]));
        assetIndex=indexes;
        metadataRequest=new globalThis.AbortController();
        element('partial').hidden=!partial;
        more.hidden=!partial || !page.hasMore || !onMore;
        more.textContent='下一页';
        query.placeholder='搜索全部资产标题';
        query.setAttribute('aria-label',query.placeholder);
        const intro = !enteredSphere && !restore?.selectedId && !restore?.camera?.large;
        // 同一份授权拓扑有两套独立的镜头和坐标。切换不重跑会话，也不刷新接口。
        let model = prepared;
        let flat = preferFlat && !!model;
        let flatCamera = restore?.camera?.flat ? restore.camera : null;
        let globeCamera = flatCamera ? null : restore?.camera;
        const options = () => ({layout:positions, metadata, titlesVisible,
          initiallySuspended:shouldSuspend(), onLabels:fetchMetadata});
        function mount(first) {
          showProjection(flat);
          events.play(false,true);
          if (flat) {
            return createFlatCanvas(canvas,topology,events,{...options(),model,camera:flatCamera});
          }
          const sphere = createLargeCanvas(canvas,topology,events,{
            ...options(), camera:globeCamera, latest:indexes.get(page.latestAssetId),
            intro:first && intro, additions:first ? saved?.additions : undefined,
            initiallySuspended:shouldSuspend() || removed.size > 0,
          });
          if (sphere && removed.size) {
            for (const i of removed) sphere.remove(i);
            sphere.setSuspended(shouldSuspend());
          }
          return sphere;
        }
        view = mount(true);
        if(!view){canDraw=false;presentDetails(page,null,restore);return;}
        projection.hidden = false;
        function swap(next) {
          if (next === flat) return;
          if (flat) flatCamera = view.snapshot();
          else {
            if (exploration === 'browse') view.closeBrowse();
            globeCamera = view.snapshot();
          }
          view.destroy();
          flat = next;
          stage.classList.remove('arriving');
          events.landing(false);
          events.indicate(null);
          events.homeChanged(false);
          setExploration(null);
          const camera = flat ? flatCamera : globeCamera;
          view = mount(false);
          if (!view) { canDraw=false; presentDetails(page,null,snapshot()); return; }
          if (flat) for (const i of removed) view.remove(i);
          if (selected !== null) select(selected,camera?.selectedId !== topology.ids[selected]);
        }
        function fillRelations() {
          if (destroyed || topology !== largeTopology || !flat || !model.partial || cancelFlat) return;
          cancelFlat = completeFlatLayout(topology,model,result => {
            if (destroyed || topology !== largeTopology || !flat || !preferFlat) return;
            cancelFlat = null;
            if (result) view.completeRelations(result);
            else notice('部分连线暂未加载',() => { notice(); fillRelations(); });
          },onFlatTopology,() => {
            if (!destroyed && topology === largeTopology && flat && preferFlat) {
              showGraphError('知识图谱暂时不可用',onRefresh);
            }
          });
          if (!cancelFlat) notice('部分连线暂未加载');
        }
        switchTo = next => {
          preferFlat = next;
          if (!next) {
            cancelFlat?.();
            cancelFlat = null;
            plane.removeAttribute('aria-busy');
          }
          if (next === flat) {
            if (next) fillRelations();
            return;
          }
          if (cancelFlat) return;
          if (!next || model) {
            swap(next);
            if (next) fillRelations();
            return;
          }
          // 初次排布时原画布仍能操作。切回球形、换图或离开页面都会终止排布。
          plane.setAttribute('aria-busy','true');
          cancelFlat = prepareFlatLayout(topology,positions,result => {
            if (destroyed || topology !== largeTopology || !preferFlat) return;
            cancelFlat = null;
            plane.removeAttribute('aria-busy');
            model = result;
            swap(true);
            fillRelations();
          },() => {
            if (!destroyed && topology === largeTopology && preferFlat) {
              plane.removeAttribute('aria-busy');
              showGraphError('知识图谱暂时不可用',onRefresh);
            }
          });
        };
        if (intro && appNavigation) stage.classList.add('arriving');
        enteredSphere = true;
        if (showingStats) showStats(true);
        const browseId=indexes.get(restore?.camera?.browseId);
        const id=indexes.get(restore?.selectedId);
        if(browseId!==undefined && !preferFlat) view.nextBrowse(browseId,restore.camera.beforeBrowse);
        else if(id!==undefined) {
          // 首屏搜索早于全景到达。原卡片留在屏上，只补定位和可核实的总数。
          const keepCard = result && result.assetId === topology.ids[id];
          if (keepCard) rememberAsset(result);
          select(id,!restore?.camera?.large);
          if (keepCard) events.landing(false);
        }
        if (preferFlat) switchTo(true);
      }
      if(topology.layout)show(topology.layout);
      else{
        if(!samePage){
          reset(false);
          stage.classList.add('preparing');
          element('message').textContent='正在加载图谱…';
          retry.hidden=true;
        }
        cancelLayout=prepareLayout(topology,show,local,{stable:appNavigation});
      }
      return;
    }
    presentDetails(page,focusAssetId,saved);
  }

  // 只有无法绘制 Canvas 的环境才用列表，搜索、关联页和打开原件复用原回调。
  function showCatalog(page) {
    root.classList.add('catalog');
    canvas.hidden = footer.hidden = true;
    catalog.hidden = false;
    const overview = center === null;
    if (overview) {
      const full = page.topology;
      if (full) element('partial').hidden = more.hidden = true;
      events.stats({ count:full?.ids.length ?? nodes.length, links:full?.totalEdges ?? full?.priorities.length ?? page.edges.length });
    }
    catalog.append(text('p',overview ? '资产列表' : '当前资产'));
    const add = i => catalog.append(assetRow(nodes[i], () => select(i), nodes[i].excerpt));
    if (overview) {
      for (let i = nodes.length-1; i>=0; i--) add(i);
      if (page.hasMore && onMore) {
        const next = text('button','下一页');
        next.onclick = onMore;
        catalog.append(next);
      }
    } else add(center);
    catalog.scrollTop = 0;
  }

  function presentDetails(page, focusAssetId, saved) {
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
    // 续页不销毁画布或重建已显示的行，以免打断手势、弹窗、读屏焦点或列表滚动。
    if (saved?.append && center !== null && nextCenter === center &&
        nodes.every((node,i)=>node.assetId===graph.nodes[i]?.assetId)) {
      nodes = graph.nodes;
      related.show(page,graph,center,saved.related,true);
      view?.append(graph);
      return;
    }
    reset(true, nextCenter !== null);
    nodes = graph.nodes;
    center = nextCenter;
    element('partial').hidden = !(page.nodesTruncated || page.edgesTruncated || page.hasMore);
    more.hidden = !page.hasMore || !onMore;
    more.textContent = center !== null ? '更多关联' : '下一页';
    const excerpts = nodes.some(node => node.excerpt);
    const searchLabel = onSearch?'搜索全部资产标题':excerpts ? '搜索资产标题或摘录' : '搜索当前图谱的资产标题';
    query.placeholder = searchLabel;
    query.setAttribute('aria-label', searchLabel);
    if (center !== null) {
      related.show(page, graph, center, saved?.related ?? (canDraw ? undefined : {expanded:true}));
      if (canDraw) view = createFocusCanvas(canvas, graph, center, events, recenter, saved?.camera, !!page.edgesTruncated, shouldSuspend());
    }
    if (!canDraw) showCatalog(page);
    const id = nodes.findIndex(node => node.assetId === saved?.selectedId);
    if (id>=0 && (!view || view.nodes.some(point => point.id === id))) select(id);
  }

  function showResults(rows,globalSearch=false){
    const matches=document.createDocumentFragment();
    for(const asset of rows.slice(0,30)){
      matches.append(assetRow(asset,()=>{
        closeDialog(finder);
        if(largeTopology){
          const id=assetIndex.get(asset.assetId);
          if(id!==undefined){rememberAsset(asset);select(id,true);return;}
        }else{
          const id=nodes.findIndex(node=>node.assetId===asset.assetId);
          if(id>=0&&(!canDraw || view?.nodes.some(point=>point.id===id))){select(id,true);return;}
        }
        // 全库搜索也可能命中当前局部图以外的资产。先展示卡片，等用户点「查看关联」。
        select(null,false,asset);
      },asset.excerpt??''));
    }
    element('matches').textContent=rows.length?(globalSearch?'全部资产 · ':'匹配 · ')+Math.min(rows.length,30)+' 份资产':'没有匹配的资产';
    results.replaceChildren(matches);
    results.hidden = false;
    results.scrollTop = 0;
  }

  function find(){
    clearTimeout(searchTimer);searchRequest?.abort();
    const term=query.value.trim().toLowerCase();
    if(onSearch&&term){
      results.hidden = true;
      element('matches').textContent = '正在搜索…';
      const task=searchRequest=new globalThis.AbortController();
      searchTimer=setTimeout(async()=>{
        try{const rows=await onSearch(term,task.signal);if(!task.signal.aborted&&finder.hasAttribute('open'))showResults(rows,true);}
        catch(error){
          if(task.signal.aborted)return;
          if(['AUTH_REQUIRED','AUTH_SESSION_REPLACED','FORBIDDEN','ASSET_GRAPH_DISABLED'].includes(error.message))
            showGraphError('知识图谱暂时不可用',onRefresh);
          else if(finder.hasAttribute('open'))element('matches').textContent='搜索暂时不可用';
        }
      },180);
      return;
    }
    const rows = [];
    for (const node of largeTopology ? metadata.values() : nodes) {
      if (!term || node.title.toLowerCase().includes(term) || (node.excerpt ?? '').toLowerCase().includes(term)) {
        rows.push(node);
        if (rows.length === 30) break;
      }
    }
    showResults(rows);
  }

  element('search').onclick = () => {
    query.value = '';
    openDialog(finder);
    // 显式 focus 保留 WKWebView 在原生点击回调中唤起软键盘的行为。
    query.focus();
    find();
  };
  query.oninput = find;
  query.onkeydown = e => {
    if (e.key === 'Enter' && !e.isComposing && !results.hidden) results.firstElementChild?.click();
  };
  element('cancel').onclick = () => closeDialog(finder);
  element('close').onclick = () => closeDialog(sheet);
  function dismissDrawer() {
    if (!drawer.hasAttribute('open')) return;
    closeDialog(drawer);
    onOverview?.();
    focus.focus({preventScroll:true});
  }
  element('drawer-close').onclick = dismissDrawer;
  drawer.oncancel = event => { event.preventDefault(); dismissDrawer(); };
  function dismissTop() {
    if (sheet.hasAttribute('open')) closeDialog(sheet);
    else if (drawer.hasAttribute('open')) dismissDrawer();
    else closeDialog(finder);
  }
  if (!nativeDialogs) {
    overlay.onclick = dismissTop;
    root.onkeydown = e => {
      if (e.key !== 'Escape' || !dialogOpen()) return;
      e.preventDefault();
      e.stopPropagation();
      dismissTop();
    };
  }
  for (const dialog of [sheet, finder, drawer]) {
    dialog.onclose = syncDialog;
    dialog.onclick = e => {
      const box = dialog.getBoundingClientRect();
      if (e.target === dialog && (e.clientY < box.top || e.clientY > box.bottom ||
          e.clientX < box.left || e.clientX > box.right)) {
        if (dialog === drawer) dismissDrawer();
        else closeDialog(dialog);
      }
    };
  }

  more.onclick = () => { showStats(false); onMore?.(); };
  refreshButton.onclick = async () => {
    showStats(false);
    if (!onRefresh || refreshButton.classList.contains('pending')) return;
    clearTimeout(refreshTimer);
    refreshButton.classList.remove('done');
    refreshButton.classList.add('pending');
    refreshButton.setAttribute('aria-busy','true');
    try {
      const result=await onRefresh();
      if (destroyed || !result?.ok) return;
      if (result.added) {
        notice();
        element('notice').classList.add('refreshed');
        element('note').replaceChildren('新增 ',text('strong',numbers.format(result.added)),' 份资产');
        element('notice').hidden=false;
        noticeTimer=setTimeout(()=>notice(),2000);
      } else {
        refreshButton.classList.add('done');
        refreshTimer=setTimeout(()=>refreshButton.classList.remove('done'),1000);
      }
    } catch { notice('刷新失败，请稍后重试'); }
    finally {
      refreshButton.classList.remove('pending');
      refreshButton.removeAttribute('aria-busy');
    }
  };
  reveal.onclick = () => {
    showStats(false);
    titlesVisible=!titlesVisible;
    reveal.setAttribute('aria-pressed',String(titlesVisible));
    view?.setTitles?.(titlesVisible);
    try { globalThis.localStorage?.setItem(preference,titlesVisible?'on':'off'); }
    catch { /* 保留本页偏好。 */ }
  };
  browseButton.onclick = () => {
    showStats(false);
    if (selected!==null || offPageResult) select(null);
    notice();
    view?.nextBrowse?.();
  };
  browseExit.onclick = () => view?.closeBrowse?.();
  element('clear').onclick = () => related.clear();
  recenter.onclick = () => view?.fit();
  focus.onclick = () => {
    const assetId = offPageResult?.assetId ?? (largeTopology ? largeTopology.ids[selected] : nodeAt(selected)?.assetId);
    if (!assetId || !onFocus) return;
    if (center === null) {
      relatedDrawer.begin(element('inspect').textContent, selectedCount);
      openDialog(drawer);
    }
    onFocus(assetId);
  };
  function openAsset(asset) {
    if (!asset) return;
    if (onAssetOpen) onAssetOpen(asset.assetId);
    else {
      element('sheet-title').textContent = '资产详情';
      details.replaceChildren(text('h2', asset.title));
      if (asset.excerpt) details.append(text('p', asset.excerpt));
      openDialog(sheet);
    }
  }
  open.onclick = () => openAsset(offPageResult ?? nodeAt(selected));
  function presentDrawer(page, assetId, saved) {
    if (!drawer.hasAttribute('open') || destroyed) return;
    const count = relatedDrawer.show(page, assetId, saved);
    if (count != null) setSelectionCount(count);
  }
  function updateTotal(page) {
    if (!drawer.hasAttribute('open')) return related.updateTotal(page);
    const count = relatedDrawer.updateTotal(page);
    if (count != null) setSelectionCount(count);
  }
  fit.onclick = () => {
    if (largeTopology && selected !== null && !guide.hidden) view.select(selected,true);
    else { select(null); view?.fit(); }
  };
  element('plus').onclick = () => view.change(1.3);
  element('minus').onclick = () => view.change(1 / 1.3);
  slider.oninput = () => view.slider(slider.valueAsNumber);
  element('all').onclick = onOverview ?? null;
  if (!appNavigation && onBack) {
    back.onclick = () => {
      if (exploration==='browse') view?.closeBrowse?.();
      else if (selected !== null || offPageResult) select(null);
      else if (center !== null) onOverview?.();
      else onBack();
    };
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    viewport?.removeEventListener('resize',fitSearchToKeyboard);
    if (appNavigation) globalThis.removeEventListener('resize',fitSearchToKeyboard);
    searchViewport?.destroy();
    cancelFlat?.();
    switchTo = cancelFlat = null;
    cancelLayout?.();
    resolveReady(false);
    clearTimeout(noticeTimer);
    clearTimeout(refreshTimer);
    clearTimeout(tooltipTimer);
    stylesheet.removeEventListener('load', showContent);
    stylesheet.removeEventListener('error', showContent);
    closeDialog(finder);
    closeDialog(drawer);
    closeDialog(sheet);
    metadataRequest?.abort();searchRequest?.abort();clearTimeout(searchTimer);
    related.reset();
    view?.destroy();
    view = null;
    largeTopology=metadata=assetIndex=null;
    cachedLayout = null;
    nodes = [];
    host.remove();
    shadow.replaceChildren();
  }

  stylesheet.addEventListener('load', showContent);
  stylesheet.addEventListener('error', showContent);
  container.append(host);
  if (stylesheet.sheet) showContent();
  return { prepareOverview, prepareRefresh, present, presentDrawer, closeDrawer: () => closeDialog(drawer), snapshot, busy, waiting, notice, error, destroy, ready, setVisibleHeight, updateTotal,
    searchResultId: () => offPageResult?.assetId, backButton: back, simulationButton };
}
