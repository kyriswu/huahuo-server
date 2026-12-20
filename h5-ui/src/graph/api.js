const { AbortController, TextDecoder, URLSearchParams } = globalThis;
const kinds = new Set(['creative', 'audio', 'link', 'image', 'file']);
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const maxBytes = 256 * 1024;
const expired = Symbol('AUTH_SESSION_EXPIRED');
const edgeKey = edge => edge.sourceId + '/' + edge.targetId;

function parseGraph(data, focusAssetId) {
  const focus = focusAssetId !== null;
  const { scope, nodes, edges, hasMore, nextCursor, nodesTruncated, edgesTruncated } = data ?? {};
  if (scope !== (focus ? 'focus' : 'overview') ||
      !Array.isArray(nodes) || nodes.length > (focus ? 21 : 100) ||
      !Array.isArray(edges) || edges.length > (focus ? 20 : 200) ||
      typeof nodesTruncated !== 'boolean' || typeof edgesTruncated !== 'boolean' ||
      hasMore !== (nextCursor !== null) ||
      (hasMore && (typeof nextCursor !== 'string' || !nextCursor || nextCursor.length > 512))) {
    throw new Error('INVALID_GRAPH');
  }

  const ids = new Set();
  const assets = nodes.map(node => {
    const { assetId, createdAt, title, kind } = node ?? {};
    if (typeof assetId !== 'string' || !uuid.test(assetId) || ids.has(assetId) ||
        typeof title !== 'string' || !kinds.has(kind) ||
        typeof createdAt !== 'string' || !Number.isFinite(Date.parse(createdAt))) {
      throw new Error('INVALID_GRAPH');
    }
    ids.add(assetId);
    return { assetId, createdAt, title, kind };
  });
  if (focus && !ids.has(focusAssetId)) throw new Error('INVALID_GRAPH');

  const pairs = new Set();
  const links = edges.map(edge => {
    const { sourceId, targetId, displayPriority } = edge ?? {};
    if (!ids.has(sourceId) || !ids.has(targetId) || sourceId >= targetId ||
        (displayPriority !== undefined && ![1, 2, 3].includes(displayPriority)) ||
        (focus && sourceId !== focusAssetId && targetId !== focusAssetId) || pairs.has(edgeKey(edge))) {
      throw new Error('INVALID_GRAPH');
    }
    pairs.add(edgeKey(edge));
    return { sourceId, targetId, displayPriority: displayPriority ?? 2 };
  });
  return { scope, nodes: assets, edges: links, hasMore, nextCursor, nodesTruncated, edgesTruncated };
}

// 只合并同一中心的后续分页，重复节点用最新标题，游标及截断标记沿用新页。
export function mergeFocus(previous, next) {
  if (previous.scope !== 'focus' || next.scope !== 'focus') return next;
  const nodes = new Map([...previous.nodes, ...next.nodes].map(node => [node.assetId, node]));
  if (nodes.size > 300) return next;
  const edges = new Map([...previous.edges, ...next.edges].map(edge => [edgeKey(edge), edge]));
  return { ...next, nodes: [...nodes.values()], edges: [...edges.values()] };
}

// Content-Length 可能缺失或为压缩前后的不同长度，以实际读取到的字节数为准。
async function readBody(response) {
  if (Number(response.headers.get('Content-Length')) > maxBytes) {
    await response.body?.cancel();
    throw new Error('INVALID_GRAPH');
  }
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const reader = response.body?.getReader?.();
  if (!reader) {
    const bytes = await response.arrayBuffer();
    if (bytes.byteLength > maxBytes) throw new Error('INVALID_GRAPH');
    return JSON.parse(decoder.decode(bytes));
  }
  let length = 0, text = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) return JSON.parse(text + decoder.decode());
    length += value.byteLength;
    if (length > maxBytes) {
      await reader.cancel();
      throw new Error('INVALID_GRAPH');
    }
    text += decoder.decode(value, { stream: true });
  }
}

async function requestGraph(fetchImpl, auth, focusAssetId, cursor, signal) {
  const params = new URLSearchParams();
  if (focusAssetId !== null) params.set('focusAssetId', focusAssetId);
  if (cursor !== null) params.set('cursor', cursor);
  const query = params.toString();
  const headers = {
    Accept: 'application/json', Authorization: 'Bearer ' + auth.jwt, clienttype: 'app', devicename: '',
  };
  for (const key of ['clientversion', 'timezone', 'devicename']) {
    const value = auth.clientHeaders?.[key];
    if (typeof value === 'string' && value) headers[key] = value;
  }

  const response = await fetchImpl('/api/v1/asset-graph' + (query ? '?' + query : ''), {
    method: 'GET', headers, signal, credentials: 'omit', redirect: 'error', cache: 'no-store',
  });
  const { status } = response;
  const challenge = response.headers.get('WWW-Authenticate') ?? '';
  if (status === 401 && /\bBearer\s+/i.test(challenge) && /\breason\s*=\s*"AUTH_SESSION_REPLACED"/i.test(challenge)) {
    throw new Error('AUTH_SESSION_REPLACED');
  }
  if (status === 403) throw new Error('FORBIDDEN');

  const body = await readBody(response).catch(() => null);
  const code = body?.error?.code;
  if (status === 401) {
    if (code === 'AUTH_SESSION_REPLACED') throw new Error(code);
    if (code === 'AUTH_SESSION_EXPIRED') return expired;
    throw new Error('AUTH_REQUIRED');
  }
  if (code === 'ASSET_GRAPH_DISABLED' || code === 'CONTENT_ASSET_NOT_FOUND') throw new Error(code);
  if (!response.ok || body?.success !== true) throw new Error('INVALID_GRAPH');
  return parseGraph(body.data, focusAssetId);
}

export function createGraphApi({ callApp, fetch: fetchImpl = globalThis.fetch }) {
  let credentials = null;
  const active = new Set();

  function clear(reason) {
    credentials = null;
    for (const controller of active) controller.abort(reason);
  }

  async function readAuth(expiredJwt) {
    let auth;
    try {
      auth = expiredJwt ? await callApp(1, { reason: 'expired' }) : await callApp(1);
    } catch (error) {
      if (!expiredJwt || error.message === 'AUTH_SESSION_REPLACED') throw error;
      throw new Error('AUTH_REQUIRED', { cause: error });
    }
    if (typeof auth?.jwt !== 'string' || !/^[\x21-\x7e]+$/.test(auth.jwt) || auth.jwt === expiredJwt) {
      throw new Error('AUTH_REQUIRED');
    }
    return { jwt: auth.jwt, clientHeaders: auth.clientHeaders };
  }

  // 缓存正在申请的 Promise。较晚到达的 401 也复用其他请求刚更新的凭证。
  function authorize(expiredJwt) {
    const pending = readAuth(expiredJwt);
    credentials = pending;
    pending.catch(() => { if (credentials === pending) credentials = null; });
    return pending;
  }

  async function load({ focusAssetId = null, cursor = null, signal } = {}) {
    if (signal?.aborted) throw signal.reason;
    const controller = new AbortController();
    const abort = () => controller.abort();
    const cancelled = new Promise((_, reject) => {
      controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true });
    });
    active.add(controller);
    signal?.addEventListener('abort', abort, { once: true });

    async function get(auth) {
      if (controller.signal.aborted) throw controller.signal.reason;
      const timer = globalThis.setTimeout(() => controller.abort(new Error('GRAPH_TIMEOUT')), 15000);
      try {
        return await Promise.race([requestGraph(fetchImpl, auth, focusAssetId, cursor, controller.signal), cancelled]);
      } finally {
        globalThis.clearTimeout(timer);
      }
    }

    try {
      const initial = credentials ?? authorize();
      const auth = await Promise.race([initial, cancelled]);
      const graph = await get(auth);
      if (graph !== expired) return graph;
      if (controller.signal.aborted) throw controller.signal.reason;
      const renewal = credentials === initial ? authorize(auth.jwt) : credentials;
      const next = await Promise.race([renewal, cancelled]);
      if (!next || next.jwt === auth.jwt) throw new Error('AUTH_REQUIRED');
      const retried = await get(next);
      if (retried === expired) throw new Error('AUTH_REQUIRED');
      return retried;
    } catch (error) {
      if (controller.signal.aborted) throw controller.signal.reason;
      if (error.message === 'AUTH_REQUIRED' || error.message === 'AUTH_SESSION_REPLACED') clear(error);
      throw error;
    } finally {
      active.delete(controller);
      signal?.removeEventListener('abort', abort);
    }
  }

  return { load, clear };
}
