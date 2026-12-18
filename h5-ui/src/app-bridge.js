// 注册通道不会申请登录凭证。页面根据需要调用，只有 App 能提供凭证。
const version = 1;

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

  function callApp(action, params = {}) {
    return new Promise((resolve, reject) => {
      if (closed) return reject(new Error('PAGE_CLOSED'));
      const bridge = host.HuahuoBridge;
      if (typeof bridge?.postMessage !== 'function') return reject(new Error('NO_BRIDGE'));
      const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
      const requestId = Array.from(bytes, n => n.toString(16).padStart(2, '0')).join('');
      let data = params;
      if (action === 1) data = { reason: params.reason ?? 'init' };
      if (action === 2) data = { assetId: params.assetId };
      const task = { action, resolve, reject };
      pending.set(requestId, task);
      if (action === 1) {
        task.timer = globalThis.setTimeout(() => finish(requestId, 'BRIDGE_TIMEOUT'), 20000);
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
      if (task.action === 2) finish(id, 'OPEN_CANCELLED');
    }
  }

  function dispose() {
    closed = true;
    for (const id of pending.keys()) finish(id, 'PAGE_CLOSED');
    if (host.onHuahuoMessage === receive) delete host.onHuahuoMessage;
  }

  return { callApp, cancelOpen, dispose };
}
