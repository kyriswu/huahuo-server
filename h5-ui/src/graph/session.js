import { mergeFocus } from './api.js';

const errors = new Map([
  ['AUTH_REQUIRED', '请返回 App 确认登录'],
  ['AUTH_SESSION_REPLACED', '账号已在其他设备登录，请返回 App 重新登录'],
  ['NO_BRIDGE', '请在花火 App 内打开'],
  ['FORBIDDEN', '暂无权限'],
  ['ASSET_GRAPH_DISABLED', '知识图谱暂未开放'],
  ['CONTENT_ASSET_NOT_FOUND', '资产已不可见'],
]);

// 概览只记住当前页。切换关联中心时，始终保留最初的概览和视角。
export function createGraphSession(api, bridge, ui) {
  let current = null, overview = null;
  let request = null, opening = null;

  function cancelRequest() {
    request?.abort();
    request = null;
  }

  function cancelOpen() {
    if (!opening) return;
    opening = null;
    bridge.cancelOpen();
    ui.waiting(false);
  }

  function present(page, focusAssetId, cursor, snapshot) {
    current = { page, focusAssetId, cursor: focusAssetId ? null : cursor };
    ui.present(page, focusAssetId, snapshot);
  }

  async function load({ focusAssetId = null, cursor = null, more = false, refresh = false, restore } = {}) {
    cancelRequest();
    const task = request = new globalThis.AbortController();
    ui.busy(true);
    try {
      const next = await api.load({ focusAssetId, cursor, signal: task.signal });
      if (task !== request) return;
      if (focusAssetId && current && !current.focusAssetId) {
        overview = { ...current, snapshot: ui.snapshot() };
      }
      const page = more && focusAssetId && current?.focusAssetId === focusAssetId
        ? mergeFocus(current.page, next) : next;
      present(page, focusAssetId, cursor, refresh ? ui.snapshot() : restore);
    } catch (error) {
      if (task !== request) return;
      const code = error.message;
      const retry = () => load({ focusAssetId, cursor, more, refresh, restore });
      if (!errors.has(code)) {
        const message = code === 'BRIDGE_TIMEOUT' || code === 'AUTH_UNAVAILABLE'
          ? '暂时无法获取登录信息，请重试' : '图谱加载失败，请重试';
        if (current) ui.notice(message, retry);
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
    if (!saved || force || saved.dirty) {
      current = null;
      ui.error('正在加载图谱…');
      return load({ cursor: saved?.cursor, restore: saved?.snapshot });
    }
    present(saved.page, null, saved.cursor, saved.snapshot);
  }

  function refresh() {
    cancelOpen();
    if (overview) overview.dirty = true;
    return load({ focusAssetId: current?.focusAssetId, cursor: current?.cursor, refresh: true });
  }

  async function open(assetId) {
    if (opening || !current?.page.nodes.some(node => node.assetId === assetId)) return;
    const task = opening = bridge.callApp(10, { assetId });
    ui.waiting(true);
    try {
      const result = await task;
      if (task !== opening) return;
      if (typeof result?.refresh !== 'boolean') throw new Error('OPEN_FAILED');
      if (result.refresh) {
        opening = null;
        ui.waiting(false);
        return refresh();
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
      if (assetId && current && current.focusAssetId !== assetId) return load({ focusAssetId: assetId });
    },
    more() {
      if (request || !current?.page.hasMore) return;
      return load({ focusAssetId: current.focusAssetId, cursor: current.page.nextCursor, more: true });
    },
    dispose() {
      cancelRequest();
      cancelOpen();
      current = overview = null;
      api.clear();
      bridge.dispose();
    },
  };
}
