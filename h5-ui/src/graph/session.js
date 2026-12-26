import { reuseGraphLayout } from './topology.js';
import { appendFocusPage, reconcileFocus, supplementFocus } from './focus-pages.js';

const errors = new Map([
  ['AUTH_REQUIRED', '请返回 App 确认登录'],
  ['AUTH_SESSION_REPLACED', '账号已在其他设备登录，请返回 App 重新登录'],
  ['NO_BRIDGE', '请在花火 App 内打开'],
  ['FORBIDDEN', '暂无权限'],
  ['ASSET_GRAPH_DISABLED', '知识图谱暂未开放'],
  ['CONTENT_ASSET_NOT_FOUND', '资产已不可见'],
]);

function completeIds(page) {
  if (page?.topology) return page.topology.ids;
  if (!page || page.nodesTruncated || page.edgesTruncated || page.hasMore) return null;
  return page.nodes.map(node=>node.assetId);
}

function withTopology(page,topology,previous) {
  if (page.owner && topology.owner && page.owner!==topology.owner) throw new Error('AUTH_REQUIRED');
  reuseGraphLayout(topology,previous);
  const indexes=new Map(topology.ids.map((id,index)=>[id,index]));
  const nodes=page.nodes.filter(node=>indexes.has(node.assetId));
  const metadata=new Map(nodes.map(node=>[node.assetId,node]));
  return {...page,nodes,topology,metadata,indexes,owner:topology.owner};
}

// 只有两个同账号的完整快照可以计算真实增量。关联数量变化不影响资产差集。
export function addedAssets(previous,page) {
  const before=completeIds(previous), after=completeIds(page);
  if (!before || !after || !previous.owner || previous.owner!==page.owner) return new Set();
  const known=new Set(before);
  return new Set(after.filter(id=>!known.has(id)));
}

// 概览只记住当前页。切换关联中心时，始终保留最初的概览和视角。
export function createGraphSession(api, bridge, ui) {
  let current = null, overview = null;
  let request = null, opening = null, topologyRequest = null;
  let refreshing = null, lastSuccess = -Infinity;

  function cancelRequest() {
    request?.abort();
    request = null;
    refreshing = null;
  }

  function cancelTopology(){
    topologyRequest?.abort();
    topologyRequest=null;
  }

  function loadTopology(page,camera,previous){
    if(!api.topology||(!page.nodesTruncated&&!page.edgesTruncated))return;
    cancelTopology();
    const task=topologyRequest=new globalThis.AbortController();
    const started=globalThis.performance.now();
    // Let a slow or queued panorama upgrade the existing local canvas later.
    const fallback=globalThis.setTimeout(()=>{
      if(task!==topologyRequest||current?.page!==page||!current.deferred)return;
      current.deferred=false;
      ui.present(page,null,ui.snapshot());
    },1000);
    task.done=api.topology(task.signal).then(topology=>{
      if(task!==topologyRequest)return;
      if(import.meta.env.DEV)globalThis.console.info('Graph topology ready '+JSON.stringify({nodes:topology.ids.length,edges:topology.priorities.length,ms:globalThis.performance.now()-started}));
      const full=withTopology(page,topology,previous);
      if (overview?.page === page) {
        overview.page = full;
        overview.needsPresentation = true;
        if (current?.focusAssetId && !overview.dirty && !request) {
          current.page = reconcileFocus(current.page, current.focusAssetId, full);
          ui.updateTotal?.(current.page);
        }
      } else if (current?.page === page && !current.focusAssetId) {
        const saved=ui.snapshot();
        present(full,null,current.cursor,saved?.camera?.large?saved:(camera?.camera?.large?camera:saved));
        return {ok:true};
      }
    }).catch(error=>{
      if(task!==topologyRequest)return;
      if(import.meta.env.DEV)globalThis.console.warn('Graph topology:',error);
      if(errors.has(error.message)&&error.message!=='CONTENT_ASSET_NOT_FOUND'){
        cancelRequest();current=overview=null;api.clear();ui.error(errors.get(error.message));ui.busy(false);
      } else if (overview?.page === page && overview.deferred) {
        overview.needsPresentation = true;
      } else if (current?.page === page && current.deferred) {
        // 全图超时仍可操作已授权的局部图。切换页面或账号后不再恢复它。
        current.deferred = false;
        ui.present(page, null, ui.snapshot());
      }
    }).finally(()=>{
      globalThis.clearTimeout(fallback);
      if(topologyRequest===task)topologyRequest=null;
    });
  }

  function cancelOpen() {
    if (!opening) return;
    opening = null;
    bridge.cancelOpen();
    ui.waiting(false);
  }

  function present(page, focusAssetId, cursor, snapshot) {
    // 最后一页没有下一页，但也不包含之前的资产，不能当作完整小图。
    if (cursor && !focusAssetId && !page.hasMore) page = { ...page, nodesTruncated:true };
    current = { page, focusAssetId, cursor: focusAssetId ? null : cursor };
    if (!cursor && !focusAssetId && !page.topology && api.topology &&
        (page.nodesTruncated || page.edgesTruncated) && ui.prepareOverview?.(page)) {
      current.deferred = true;
      return;
    }
    ui.present(page, focusAssetId, snapshot);
  }

  function more() {
    if (request || !(current?.page.hasMore || current?.page.extraIds?.length)) return;
    return load({ focusAssetId:current.focusAssetId, cursor:current.page.nextCursor, append:true });
  }

  async function load({ focusAssetId = null, cursor = null, append = false, refresh = false, restore } = {}) {
    if (append && current?.focusAssetId !== focusAssetId) return;
    cancelRequest();
    if(!focusAssetId)cancelTopology();
    const task = request = new globalThis.AbortController();
    const started=globalThis.performance.now();
    ui.busy(true, Boolean(focusAssetId && append));
    try {
      const supplement = append && focusAssetId && !cursor && current.page.extraIds?.length;
      const next = supplement
        ? await supplementFocus(api,current.page,focusAssetId,task.signal)
        : await api.load({ focusAssetId, cursor, signal: task.signal });
      if (task !== request) return;
      const saved = refresh ? ui.snapshot() : append && focusAssetId ? { append:true } : restore;
      const previous=refresh&&!focusAssetId?current?.page?.topology:null;
      let page = append && focusAssetId && !supplement ? appendFocusPage(current.page, next) : next;
      if (focusAssetId && !supplement && !overview?.dirty && api.assets) {
        page = reconcileFocus(page,focusAssetId,overview?.page);
      }
      // 原件被编辑后重查已查看的页，一次更新列表，避免先退回顶部。
      const restoreRows = saved?.drawer?.loaded ?? 0;
      const visited = new Set();
      while (refresh && focusAssetId && page.hasMore && page.edges.length < restoreRows) {
        if (visited.has(page.nextCursor)) throw new Error('INVALID_GRAPH');
        visited.add(page.nextCursor);
        const next = await api.load({focusAssetId,cursor:page.nextCursor,signal:task.signal});
        if (task !== request) return;
        page = appendFocusPage(page,next);
      }
      present(page,focusAssetId,cursor,saved);
      if(import.meta.env.DEV)globalThis.console.info('Graph local ready '+JSON.stringify({scope:next.scope,nodes:next.nodes.length,ms:globalThis.performance.now()-started}));
      if(!focusAssetId&&!cursor)loadTopology(next,saved,previous);
    } catch (error) {
      if (task !== request) return;
      const code = error.message;
      const retry = () => load({ focusAssetId, cursor, append, refresh, restore });
      if (!errors.has(code)) {
        const message = code === 'BRIDGE_TIMEOUT' || code === 'AUTH_UNAVAILABLE'
          ? '暂时无法获取登录信息，请重试' : focusAssetId ? '关联资产加载失败，请重试' : '图谱加载失败，请重试';
        if (overview || (current && !(current.deferred && !topologyRequest))) ui.notice(message, retry);
        else ui.error(message, retry);
        return;
      }
      cancelOpen();
      if (code === 'CONTENT_ASSET_NOT_FOUND') {
        // 即使中心已删除，仍能用原来的概览游标刷新。
        if (!overview && current) overview = { ...current, snapshot: ui.snapshot() };
        current = null;
        ui.error(errors.get(code), () => back(true), '返回概览');
      } else {
        current = overview = null;
        cancelTopology();
        api.clear();
        ui.error(errors.get(code));
      }
    } finally {
      if (task === request) {
        request = null;
        ui.busy(false);
      }
    }
  }

  function back(force = false) {
    cancelRequest();
    ui.busy(false);
    const saved = overview;
    overview = null;
    if (saved?.dirty && !force && ui.prepareRefresh) {
      current = saved;
      return refresh({force:true});
    }
    if (!saved || force || saved.dirty) {
      current = null;
      ui.error('正在加载图谱…');
      return load({ cursor: saved?.cursor, restore: saved?.snapshot });
    }
    current = { page:saved.page, cursor:saved.cursor, focusAssetId:null, deferred:saved.deferred };
    if (saved.needsPresentation) {
      current.deferred = false;
      ui.present(saved.page,null,saved.snapshot);
    }
  }

  // 手动刷新先在后台读完整数据和准备坐标。准备期间旧快照继续负责交互。
  async function updateOverview(task) {
    const previous=current.page;
    try {
      const {signal}=task;
      let page=await api.load({focusAssetId:null,cursor:null,signal});
      if (task!==request) return;
      if (!completeIds(page)) {
        if (!api.topology) throw new Error('INVALID_GRAPH');
        const topology=await api.topology(signal);
        if (task!==request) return;
        page=withTopology(page,topology,previous.topology);
      }
      if (previous.owner && page.owner && previous.owner!==page.owner) throw new Error('AUTH_REQUIRED');
      const additions=addedAssets(previous,page);
      await ui.prepareRefresh(page,signal);
      if (task!==request) return;
      const saved=ui.snapshot();
      present(page,null,null,{...saved,refresh:true,additions});
      lastSuccess=globalThis.performance.now();
      return {ok:true,added:additions.size};
    } catch (error) {
      if (task!==request) return;
      lastSuccess=-Infinity;
      if (errors.has(error.message) && error.message!=='CONTENT_ASSET_NOT_FOUND') {
        cancelOpen();
        current=overview=null;
        api.clear();
        ui.error(errors.get(error.message));
      } else ui.notice('刷新失败，请稍后重试');
      return {ok:false};
    } finally {
      if (task===request) {
        request=null;
        refreshing=null;
      }
    }
  }

  function refresh({force=false}={}) {
    if (!force && refreshing) return refreshing;
    if (!force && topologyRequest) return topologyRequest.done;
    cancelOpen();
    cancelTopology();
    if (!overview && current && ui.prepareRefresh) {
      if (!force && globalThis.performance.now()-lastSuccess<10000) return Promise.resolve({ok:true});
      cancelRequest();
      const task=request=new globalThis.AbortController();
      refreshing=updateOverview(task);
      return refreshing;
    }
    if (overview) overview.dirty = true;
    return load({focusAssetId:current?.focusAssetId,cursor:current?.page?.topology ? null : current?.cursor,refresh:true});
  }

  async function open(assetId) {
    if (opening || !current || !assetId) return;
    if (!current.page.nodes.some(node => node.assetId === assetId) && !current.page.metadata?.has(assetId) &&
        ui.searchResultId?.() !== assetId) return;
    const task = opening = bridge.callApp(10, { assetId });
    ui.waiting(true);
    try {
      const result = await task;
      if (task !== opening) return;
      if (typeof result?.refresh !== 'boolean') throw new Error('OPEN_FAILED');
      if (result.refresh) {
        opening = null;
        ui.waiting(false);
        return refresh({force:true});
      }
    } catch {
      if (task === opening) ui.notice('资产暂时无法打开');
    } finally {
      if (task === opening) {
        opening = null;
        ui.waiting(false);
      }
    }
  }

  return {
    refresh, open, back,
    focus(assetId) {
      if (!assetId || !current || current.focusAssetId === assetId) return;
      if (!overview) overview = { ...current, snapshot:ui.snapshot() };
      return load({focusAssetId:assetId});
    },
    more: () => more(),
    dispose() {
      cancelRequest();
      cancelTopology();
      cancelOpen();
      current = overview = null;
      api.clear();
      bridge.dispose();
    },
  };
}
