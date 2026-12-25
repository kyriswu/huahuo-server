import { parseSafeArea, parseVisibleHeight } from './app-bridge.js';

export function applyPageSafeArea(container, safeArea) {
  for (const side of ['top', 'right', 'bottom', 'left']) {
    container.style.setProperty('--app-host-' + side, Math.ceil(safeArea?.[side] ?? 0) + 'px');
  }
}

// App 的导航操作与页面业务请求分别处理。返回成功后只等待 App 关闭当前页。
export function createPageNavigation({ callApp }, back, notice, applySafeArea, applyVisibleHeight = () => {}) {
  let closed = false, returning = false, title, visibilityRequest = 0;
  let safeArea = null, visibleHeight = null, watchTimer, watching, refreshing = false;
  back.hidden = true;

  function updateSafeArea(next) {
    if (safeArea && next && Object.keys(next).every(side => safeArea[side] === next[side])) return;
    safeArea = next;
    applySafeArea(next);
  }

  function updateVisibleHeight(next) {
    if (visibleHeight === next) return;
    visibleHeight = next;
    applyVisibleHeight(next);
  }

  function scheduleWatch(delay = 0) {
    if (closed || !safeArea || watching || refreshing || watchTimer !== undefined) return;
    watchTimer = globalThis.setTimeout(watchSafeArea, delay);
  }

  async function watchSafeArea() {
    watchTimer = undefined;
    if (closed || !safeArea) return;
    const watch = watching = {};
    const request = visibilityRequest;
    let delay = 0;
    try {
      const managed = visibleHeight !== null;
      const result = await callApp(5, managed ? { after: safeArea, visibleHeight } : { after: safeArea });
      if (closed || request !== visibilityRequest || !safeArea) return;
      const next = parseSafeArea(result?.safeArea);
      const height = parseVisibleHeight(result?.visibleHeight);
      if (next && (!managed || height !== null)) {
        updateSafeArea(next);
        if (managed) updateVisibleHeight(height);
      }
      else delay = 1000;
    } catch {
      delay = 1000;
    } finally {
      if (watching === watch) {
        watching = null;
        scheduleWatch(delay);
      }
    }
  }

  back.onclick = async () => {
    if (closed || returning) return;
    returning = back.disabled = true;
    try {
      await callApp(2);
    } catch (error) {
      if (closed || error.message === 'PAGE_CLOSED') return;
      returning = back.disabled = false;
      notice('暂时无法返回，请重试');
    }
  };

  async function setVisible(visible) {
    if (closed) return false;
    const request = ++visibilityRequest;
    if (!visible) {
      // 先取得整屏安全区并摆好返回入口，再让 App 扩展 WebView。
      // 旧 App 不支持安全区动作时，保留其原生导航栏。
      try {
        let result = await callApp(5);
        if (closed || request !== visibilityRequest) return false;
        let height = null;
        if (result?.keyboardViewport === true) {
          // 旧 App 不声明该能力，旧 H5 也不会主动接管键盘避让。
          result = await callApp(5, { keyboardViewport: true });
          if (closed || request !== visibilityRequest) return false;
          height = parseVisibleHeight(result?.visibleHeight);
          if (height === null) return false;
        }
        const next = parseSafeArea(result?.safeArea);
        if (!next) return false;
        updateSafeArea(next);
        updateVisibleHeight(height);
        back.hidden = false;
      } catch {
        return false;
      }
    }
    try {
      await callApp(3, { visible });
      if (closed || request !== visibilityRequest) return false;
      back.hidden = visible;
      if (visible) {
        globalThis.clearTimeout(watchTimer);
        watchTimer = undefined;
        updateSafeArea(null);
        updateVisibleHeight(null);
      } else {
        scheduleWatch();
      }
      return true;
    } catch {
      // 超时后也可能已经隐藏顶栏，保留可点击的网页返回入口及安全区。
      if (!closed && request === visibilityRequest) scheduleWatch();
      return false;
    }
  }

  function setTitle(next) {
    if (closed || title === next) return;
    title = next;
    // 网页标题独立渲染，原生标题设置失败不影响网页。
    callApp(4, { title }).catch(() => {});
  }

  async function refreshViewport() {
    if (closed || !safeArea || visibleHeight === null || refreshing) return;
    // 原生详情遮住网页时可能丢弃旧长轮询的回复。返回后立即读当前值并接续监听。
    refreshing = true;
    globalThis.clearTimeout(watchTimer);
    watchTimer = undefined;
    watching = null;
    try {
      await setVisible(false);
    } finally {
      refreshing = false;
      scheduleWatch();
    }
  }

  function dispose() {
    closed = true;
    globalThis.clearTimeout(watchTimer);
    watchTimer = undefined;
    back.onclick = null;
  }
  return { setVisible, setTitle, refreshViewport, dispose };
}
