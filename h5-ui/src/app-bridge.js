// 注册通道不会申请登录凭证。页面根据需要调用，只有 App 能提供凭证。
const version = 1;
const assetIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const sides = ['left', 'top', 'right', 'bottom'];

export function parseSafeArea(value) {
  if (!value || typeof value !== 'object' || Object.keys(value).length !== sides.length ||
      sides.some(side => !Number.isFinite(value[side]) || value[side] < 0)) return null;
  return Object.fromEntries(sides.map(side => [side, value[side]]));
}

export function parseVisibleHeight(value) {
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function messageData(action, params) {
  switch (action) {
    case 1:
      return { reason: params?.reason ?? 'init' };
    case 2:
      // 禁止将旧版的打开原件请求误当作关闭 WebView。
      if (params && typeof params === 'object' && !Array.isArray(params) &&
          Object.keys(params).length === 0) return {};
      break;
    case 3:
      if (typeof params?.visible === 'boolean') return { visible: params.visible };
      break;
    case 4:
      if (typeof params?.title === 'string' && params.title.trim()) return { title: params.title.trim() };
      break;
    case 5:
      if (params && typeof params === 'object' && !Array.isArray(params)) {
        if (Object.keys(params).length === 0) return {};
        if (Object.keys(params).length === 1 && params.keyboardViewport === true) return { keyboardViewport: true };
        const after = parseSafeArea(params.after);
        if (Object.keys(params).length === 1 && after) return { after };
        const visibleHeight = parseVisibleHeight(params.visibleHeight);
        if (Object.keys(params).length === 2 && after && visibleHeight !== null) return { after, visibleHeight };
      }
      break;
    case 10:
      if (typeof params?.assetId === 'string' && assetIdPattern.test(params.assetId)) {
        return { assetId: params.assetId };
      }
      break;
    default:
      throw new Error('UNSUPPORTED_ACTION');
  }
  throw new Error('INVALID_PARAMS');
}

export function createAppBridge(host = globalThis) {
  const pending = new Map();
  let closed = false;

  function finish(id, error, data) {
    const task = pending.get(id);
    pending.delete(id);
    globalThis.clearTimeout(task.timer);
    if (error) task.reject(new Error(error));
    else task.resolve(data);
  }

  function receive(message) {
    const task = pending.get(message?.requestId);
    if (!task || message.v !== version || message.action !== task.action ||
        typeof message.ok !== 'boolean') return;
    finish(message.requestId, message.ok ? null : message.error?.code || 'BRIDGE_ERROR', message.data);
  }
  host.onHuahuoMessage = receive;
  // 部分 Android 内核支持安全消息通道，但没有文档启动脚本。
  const channel = host.HuahuoBridge;
  if (host.top === host && channel && !host.webkit?.messageHandlers?.HuahuoBridge &&
      typeof channel.onmessage !== 'function') {
    channel.onmessage = event => {
      try {
        host.onHuahuoMessage?.(JSON.parse(event.data));
      } catch { /* 忽略无法解析的回复。 */ }
    };
  }

  function callApp(action, params = {}) {
    return new Promise((resolve, reject) => {
      if (closed) return reject(new Error('PAGE_CLOSED'));
      const data = messageData(action, params);
      const bridge = host.HuahuoBridge;
      if (typeof bridge?.postMessage !== 'function') return reject(new Error('NO_BRIDGE'));
      const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
      const requestId = Array.from(bytes, n => n.toString(16).padStart(2, '0')).join('');
      const task = { action, resolve, reject };
      pending.set(requestId, task);
      if (action !== 10) {
        const timeout = action === 1 || (action === 5 && data.after) ? 20000 : 5000;
        task.timer = globalThis.setTimeout(() => finish(requestId, 'BRIDGE_TIMEOUT'), timeout);
      }
      try {
        bridge.postMessage(JSON.stringify({ v: version, action, requestId, data }));
      } catch {
        if (pending.has(requestId)) finish(requestId, 'BRIDGE_ERROR');
      }
    });
  }

  // 查看原件没有超时。手动刷新可解除等待，丢弃原请求的迟到回复。
  function cancelOpen() {
    for (const [id, task] of pending) {
      if (task.action === 10) finish(id, 'OPEN_CANCELLED');
    }
  }

  function dispose() {
    closed = true;
    for (const id of pending.keys()) finish(id, 'PAGE_CLOSED');
    if (host.onHuahuoMessage === receive) delete host.onHuahuoMessage;
  }

  return { callApp, cancelOpen, dispose };
}
