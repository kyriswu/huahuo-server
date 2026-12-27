// Keep the cached graph at its pre-search size while the native keyboard animates.
// The modal still uses the live viewport. On dismissal the existing graph is
// revealed immediately, and its renderer resumes only after the viewport settles.
export function createSearchViewport(host, onReleased) {
  const win = host.ownerDocument.defaultView;
  const viewport = win.visualViewport;
  let nativeHeight = null;
  const visibleHeight = () => Math.min(viewport?.height ?? win.innerHeight, nativeHeight ?? Infinity);
  const measure = () => ({
    width: win.innerWidth,
    height: win.innerHeight,
    visible: visibleHeight(),
    top: viewport?.offsetTop ?? 0,
  });
  let before = null, closing = false, settleTimer, deadline;

  function cancelTimers() {
    globalThis.clearTimeout(settleTimer);
    globalThis.clearTimeout(deadline);
  }

  function release() {
    if (!before || !closing) return;
    cancelTimers();
    before = null;
    closing = false;
    host.style.removeProperty('height');
    onReleased();
  }

  function restored() {
    const current = measure();
    // 支持宿主固定 WebView 的版本直接比较当前窗口和可见区域，适应横屏与分屏。
    if (nativeHeight !== null) return current.visible >= current.height-12 && Math.abs(current.top)<=12;
    // An orientation change can leave a different full viewport. Let its
    // resize sequence settle instead of waiting for the old dimensions.
    if (Math.abs(current.width-before.width)>2) return true;
    return current.height >= before.height-12 && current.visible >= before.visible-12 &&
      Math.abs(current.top-before.top)<=12;
  }

  function resized() {
    if (!before) return;
    if (Math.abs(win.innerWidth-before.width)>2) host.style.removeProperty('height');
    if (!closing) return;
    globalThis.clearTimeout(settleTimer);
    if (restored()) {
      settleTimer = globalThis.setTimeout(() => {
        if (closing && restored()) release();
      }, 64);
    }
  }

  win.addEventListener('resize',resized);
  viewport?.addEventListener('resize',resized);
  viewport?.addEventListener('scroll',resized);

  return {
    get holding() { return before !== null; },
    get visibleHeight() { return visibleHeight(); },
    setVisibleHeight(height) {
      if (nativeHeight === height) return;
      nativeHeight = height;
      if (before && nativeHeight !== null) host.style.removeProperty('height');
      resized();
    },
    begin() {
      cancelTimers();
      closing = false;
      if (before) return;
      const height = host.getBoundingClientRect().height;
      if (!height) return;
      before = measure();
      if (nativeHeight === null) host.style.height = height+'px';
    },
    end() {
      if (!before || closing) return;
      closing = true;
      // Some old WebViews never report the last keyboard inset or resize.
      // Bound the wait so a missing event cannot permanently suspend the graph.
      deadline = globalThis.setTimeout(release,850);
      resized();
    },
    destroy() {
      cancelTimers();
      before = null;
      closing = false;
      host.style.removeProperty('height');
      win.removeEventListener('resize',resized);
      viewport?.removeEventListener('resize',resized);
      viewport?.removeEventListener('scroll',resized);
    },
  };
}
