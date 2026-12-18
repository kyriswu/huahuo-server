// App 的导航操作与登录、图谱请求分别处理。返回成功后只等待 App 关闭当前页。
export function createGraphNavigation({ callApp }, back, notice) {
  let closed = false, returning = false, title, visibilityRequest = 0;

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
    // 隐藏原生顶栏之前先提供网页返回入口。恢复时要等原生确认。
    if (visible === false) back.hidden = false;
    try {
      await callApp(3, { visible });
      if (closed || request !== visibilityRequest) return false;
      back.hidden = visible;
      return true;
    } catch {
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
    back.onclick = null;
  }
  return { setVisible, setTitle, dispose };
}
