import { parseSafeArea } from '../app-bridge.js';

// App 的导航操作与登录、图谱请求分别处理。返回成功后只等待 App 关闭当前页。
export function createGraphNavigation({ callApp }, back, notice, applySafeArea) {
  let closed = false, returning = false, title, visibilityRequest = 0;
  let safeArea = null, watchTimer, watching = false;
  back.hidden = true;

  function updateSafeArea(next) {
    safeArea = next;
    applySafeArea(next);
  }

  function scheduleWatch(delay = 0) {
    if (closed || !safeArea || watching || watchTimer !== undefined) return;
    watchTimer = globalThis.setTimeout(watchSafeArea, delay);
  }

  async function watchSafeArea() {
    watchTimer = undefined;
    if (closed || !safeArea) return;
    watching = true;
    const request = visibilityRequest;
    let delay = 0;
    try {
      const result = await callApp(5, { after: safeArea });
      if (closed || request !== visibilityRequest || !safeArea) return;
      const next = parseSafeArea(result?.safeArea);
      if (next) updateSafeArea(next);
      else delay = 1000;
    } catch {
      delay = 1000;
    } finally {
      watching = false;
      scheduleWatch(delay);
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
        const result = await callApp(5);
        if (closed || request !== visibilityRequest) return false;
        const next = parseSafeArea(result?.safeArea);
        if (!next) return false;
        updateSafeArea(next);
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

  function dispose() {
    closed = true;
    globalThis.clearTimeout(watchTimer);
    watchTimer = undefined;
    back.onclick = null;
  }
  return { setVisible, setTitle, dispose };
}
