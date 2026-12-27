import { decodeTopology, topologyMaxBytes } from './topology.js';
const { AbortController, TextDecoder, URLSearchParams } = globalThis;
const kinds = new Set(['creative', 'audio', 'link', 'image', 'file']);
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const maxBytes = 256 * 1024;
const expired = Symbol('AUTH_SESSION_EXPIRED');
const edgeKey = edge => edge.sourceId + '/' + edge.targetId;

// 只用 sub 隔离布局缓存和续期前后的会话。读取权限始终由服务端验证。
function layoutOwner(jwt) {
  try {
    const payload = jwt.split('.')[1].replaceAll('-', '+').replaceAll('_', '/');
    const { sub } = JSON.parse(globalThis.atob(payload));
    return typeof sub === 'string' && uuid.test(sub) ? sub : null;
  } catch { return null; }
}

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
  const page = { scope, nodes: assets, edges: links, hasMore, nextCursor, nodesTruncated, edgesTruncated };
  if (focus && data.relatedAssetCount !== undefined) {
    const count = data.relatedAssetCount;
    if (!Number.isSafeInteger(count) || count < links.length + Number(hasMore)) throw new Error('INVALID_GRAPH');
    page.relatedAssetCount = count;
  }
  return page;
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

async function requestGraph(fetchImpl, auth, focusAssetId, cursor, signal, operation, details) {
  const params = new URLSearchParams();
  if (focusAssetId !== null) params.set('focusAssetId', focusAssetId);
  if (cursor !== null) params.set('cursor', cursor);
  if (operation) params.set('view', operation);
  if (details?.ids) params.set('ids', details.ids.join(','));
  if (details?.q) params.set('q', details.q);
  const query = params.toString();
  const mediaType = operation === 'topology' ? 'application/octet-stream' : 'application/json';
  const headers = {
    Accept: operation === 'topology' && details?.fullTopology ? mediaType : mediaType + '; profile="sphere"',
    Authorization: 'Bearer ' + auth.jwt, clienttype: auth.clientType, devicename: '',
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

  if (response.ok && operation === 'topology') {
    if (!response.headers.get('Content-Type')?.includes('application/octet-stream')) throw new Error('INVALID_GRAPH');
    if (Number(response.headers.get('Content-Length')) > topologyMaxBytes) {
      await response.body?.cancel();
      throw new Error('INVALID_GRAPH');
    }
    const reader=response.body?.getReader();
    if (!reader) return {...decodeTopology(await response.arrayBuffer()),owner:layoutOwner(auth.jwt)};
    const chunks=[];
    let length=0;
    while(true){
      const {done,value}=await reader.read();
      if(done)break;
      length+=value.byteLength;
      if(length>topologyMaxBytes){await reader.cancel();throw new Error('INVALID_GRAPH');}
      chunks.push(value);
    }
    const merged=new Uint8Array(length);
    let offset=0;
    for(const chunk of chunks){merged.set(chunk,offset);offset+=chunk.byteLength;}
    const topology=decodeTopology(merged.buffer);
    if(globalThis.crypto?.subtle){
      const digest=await globalThis.crypto.subtle.digest('SHA-256',merged.buffer);
      topology.key='layout-v8-'+Array.from(new Uint8Array(digest),byte=>byte.toString(16).padStart(2,'0')).join('');
    }
    topology.owner=layoutOwner(auth.jwt);
    return topology;
  }
  const body = await readBody(response).catch(() => null);
  const code = body?.error?.code;
  if (status === 401) {
    if (code === 'AUTH_SESSION_REPLACED') throw new Error(code);
    // JWT 到期或已被宿主刷新时，认证网关可能只返回通用的 UNAUTHORIZED。
    // 交给宿主更新凭证一次，仍被拒绝时沿用现有登录失效处理。
    if (code === 'AUTH_SESSION_EXPIRED' || code === 'AUTH_TOKEN_INVALID' || code === 'UNAUTHORIZED') return expired;
    throw new Error('AUTH_REQUIRED');
  }
  if (code === 'ASSET_GRAPH_DISABLED' || code === 'CONTENT_ASSET_NOT_FOUND') throw new Error(code);
  if (status === 503 && code === 'ASSET_GRAPH_BUSY') throw new Error(code);
  if (!response.ok || body?.success !== true) throw new Error('INVALID_GRAPH');
  if(operation==='assets'){
    if(!Array.isArray(body.data)||body.data.length>100)throw new Error('INVALID_GRAPH');
    const result=parseGraph({scope:'overview',nodes:body.data,edges:[],hasMore:false,nextCursor:null,nodesTruncated:false,edgesTruncated:false},null);
    return result.nodes;
  }
  const page = parseGraph(body.data, focusAssetId);
  const owner = layoutOwner(auth.jwt);
  if (owner && !focusAssetId) page.owner = owner;
  return page;
}

export function createGraphApi({ getCredentials, clientType = 'web', fetch: fetchImpl = globalThis.fetch }) {
  if (typeof getCredentials !== 'function' || !['app', 'web'].includes(clientType)) {
    throw new TypeError('INVALID_GRAPH_HOST');
  }
  let credentials = null;
  const active = new Set();

  function clear(reason) {
    credentials = null;
    for (const controller of active) controller.abort(reason);
  }

  async function readAuth(expiredJwt) {
    let auth;
    try {
      auth = await getCredentials(expiredJwt ? 'expired' : 'initial');
    } catch (error) {
      if (!expiredJwt || error.message === 'AUTH_SESSION_REPLACED') throw error;
      throw new Error('AUTH_REQUIRED', { cause: error });
    }
    if (typeof auth?.jwt !== 'string' || !/^[\x21-\x7e]+$/.test(auth.jwt) || auth.jwt === expiredJwt) {
      throw new Error('AUTH_REQUIRED');
    }
    // 在并发请求取得新凭证前检查账号，避免新账号的数据补到旧图上。
    const previousOwner = expiredJwt && layoutOwner(expiredJwt);
    if (previousOwner && previousOwner !== layoutOwner(auth.jwt)) throw new Error('AUTH_REQUIRED');
    return { jwt: auth.jwt, clientType, clientHeaders: auth.clientHeaders };
  }

  // 缓存正在申请的 Promise。较晚到达的 401 也复用其他请求刚更新的凭证。
  function authorize(expiredJwt) {
    const pending = readAuth(expiredJwt);
    credentials = pending;
    pending.catch(() => { if (credentials === pending) credentials = null; });
    return pending;
  }

  async function load({ focusAssetId = null, cursor = null, signal, operation = '', details } = {}) {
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
        for (let retry=0;;retry++) {
          try {
            return await Promise.race([requestGraph(fetchImpl, auth, focusAssetId, cursor, controller.signal,operation,details), cancelled]);
          } catch(error) {
            if(operation!=='topology'||error.message!=='ASSET_GRAPH_BUSY'||retry>=2||controller.signal.aborted)throw error;
            // A panorama is a background read. Spread retries across clients,
            // retaining the existing overall request deadline and cancellation.
            const base=1000*2**retry;
            let backoff;
            try{
              await Promise.race([new Promise(resolve=>{
                backoff=globalThis.setTimeout(resolve,base+Math.floor(Math.random()*base));
              }),cancelled]);
            }finally{globalThis.clearTimeout(backoff);}
          }
        }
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

  return { load, clear,
    topology: signal=>load({operation:'topology',signal}),
    fullTopology: signal=>load({operation:'topology',details:{fullTopology:true},signal}),
    assets: (ids,signal)=>load({operation:'assets',details:{ids},signal}),
    search: (q,signal)=>load({operation:'assets',details:{q},signal}),
  };
}
