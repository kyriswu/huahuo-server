import './mock.css';
import { makeDemo } from './model.js';

const { Response, Headers, URL, setTimeout, clearTimeout } = globalThis;
const kinds = ['creative', 'file', 'audio', 'image', 'link'];
const examples = ['访谈笔记', '访谈提纲.pdf'];

// 整个模拟会话只存在这一页。概览、关联和模拟 App 共用一份可编辑数据。
function fixture(mode) {
  const { nodes, neighbors } = makeDemo();
  const count = mode === 'empty' ? 0 : mode === 'sample' ? 2 : nodes.length;
  const assets = new Map();
  for (let i = 0; i < count; i++) {
    const assetId = '00000000-0000-4000-8000-' + String(i + 1).padStart(12, '0');
    const title = examples[i] ?? nodes[i].title;
    const kind = kinds[i % kinds.length];
    const date = i === 0 ? Date.UTC(2026, 11, 1, 9) : Date.UTC(2026, 11, 2, 8 + i);
    const createdAt = new Date(date).toISOString().replace('.000Z', 'Z');
    assets.set(assetId, { assetId, title, kind, createdAt, index: i });
  }
  // 「访谈笔记」有两页直接关联。第 8 个节点仍是独立资产。
  for (let i = 8; i < 28; i++) {
    neighbors[0].push(i);
    neighbors[i].push(0);
  }
  return { assets, neighbors, notes: nodes };
}

function failure(status, code) {
  return Response.json({ success: false, error: { code } }, { status });
}

function graphPage({ assets, neighbors }, params) {
  const focusId = params.get('focusAssetId');
  const focus = assets.get(focusId);
  if (focusId !== null && !focus) return failure(404, 'CONTENT_ASSET_NOT_FOUND');

  const scope = focus ? 'focus' : 'overview';
  const all = Array.from(assets.values());
  const list = focus ? all.filter(a => neighbors[focus.index].includes(a.index)) : all;
  const limit = focus ? 20 : 100;
  // 保留特殊字符，检验 H5 是否只对游标编码一次。
  const cursor = offset => (focusId ?? scope) + '+/' + offset + '=';
  let offset = 0;
  if (params.has('cursor')) {
    offset = list.findIndex((_, i) => cursor(i) === params.get('cursor'));
    if (offset < 0) return failure(400, 'INVALID_PARAMS');
  }
  const page = list.slice(offset, offset + limit);
  if (focus) page.unshift(focus);
  const hasMore = offset + limit < list.length;
  const edges = [];
  for (const source of page) {
    for (const target of page) {
      if (source.assetId >= target.assetId || (focus && source !== focus && target !== focus)) continue;
      if (neighbors[source.index].includes(target.index)) {
        edges.push({ sourceId: source.assetId, targetId: target.assetId });
      }
    }
  }
  return Response.json({ success: true, data: {
    scope, nodes: page.map(({ assetId, title, kind, createdAt }) => ({ assetId, title, kind, createdAt })),
    edges: edges.slice(0, 200), hasMore, nextCursor: hasMore ? cursor(offset + limit) : null,
    nodesTruncated: hasMore, edgesTruncated: edges.length > 200,
  } });
}

function openOriginal({ assets, notes }, asset, onReturn) {
  const { document } = globalThis;
  const dialog = document.createElement('dialog');
  dialog.id = 'mock-original';
  dialog.setAttribute('aria-labelledby', 'mock-heading');
  dialog.innerHTML = `
    <form method="dialog">
      <small>模拟 App</small>
      <h2 id="mock-heading"></h2>
      <p></p>
      <label>资产标题<input maxlength="100" autocomplete="off" required></label>
      <div>
        <button value="back" formnovalidate autofocus>返回图谱</button>
        <button value="save">保存并返回</button>
      </div>
      <button value="delete" formnovalidate>模拟删除</button>
    </form>`;
  const file = asset.kind === 'file';
  dialog.querySelector('h2').textContent = file ? '文档预览' : '资产详情';
  dialog.querySelector('p').textContent = file
    ? '01　第一次独立完成的作品\n02　拍摄过程中最难忘的细节\n03　下一次想尝试的题材'
    : notes[asset.index].excerpt;
  const title = dialog.querySelector('input');
  title.value = asset.title;
  title.oninput = () => { dialog.querySelector('[value=save]').disabled = !title.value.trim(); };
  dialog.onclose = () => {
    const renamed = title.value.trim();
    const changed = dialog.returnValue === 'save' && renamed && renamed !== asset.title;
    if (changed) asset.title = renamed;
    const deleted = dialog.returnValue === 'delete' && assets.delete(asset.assetId);
    dialog.remove();
    onReturn(Boolean(changed || deleted));
  };
  document.body.append(dialog);
  dialog.showModal();
  return dialog;
}

function wait(delay, signal) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort);
      resolve();
    }, delay);
    function abort() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    signal?.addEventListener('abort', abort, { once: true });
  });
}

function bindMockNavigation(navigation, setVisible, back) {
  const { document } = globalThis;
  const toggle = document.getElementById('simulation');
  const bar = document.createElement('nav');
  bar.id = 'mock-nav';
  bar.setAttribute('aria-label', '模拟 App 顶部导航栏');
  const exit = document.createElement('button');
  exit.textContent = '返回';
  exit.setAttribute('aria-label', '模拟 App 返回');
  exit.onclick = back;
  const title = document.createElement('strong');
  const label = document.createElement('small');
  label.textContent = '模拟 App';
  bar.append(exit, title, label);
  document.getElementById('atlas').prepend(bar);
  toggle.setAttribute('aria-controls', bar.id);
  toggle.onclick = async () => {
    toggle.disabled = true;
    try {
      await setVisible(!navigation.visible);
    } finally {
      toggle.disabled = false;
    }
  };
  function render() {
    bar.hidden = !navigation.visible;
    title.textContent = navigation.title;
    toggle.title = navigation.visible ? '隐藏模拟 App 顶部导航栏' : '显示模拟 App 顶部导航栏';
    toggle.setAttribute('aria-label', toggle.title);
    toggle.setAttribute('aria-expanded', String(navigation.visible));
  }
  render();
  return {
    render,
    dispose() {
      toggle.onclick = null;
      bar.remove();
    },
  };
}

function showHome() {
  const { document } = globalThis;
  const home = document.createElement('section');
  home.id = 'mock-home';
  const heading = document.createElement('h2');
  heading.textContent = '已返回模拟首页';
  const enter = document.createElement('button');
  enter.textContent = '重新进入图谱';
  enter.onclick = () => globalThis.location.reload();
  home.append(heading, enter);
  document.body.replaceChildren(home);
  enter.focus();
}

export function installMock(mode, onBack) {
  if (!import.meta.env.DEV || !mode || !['localhost', '127.0.0.1', '[::1]'].includes(globalThis.location.hostname)
      || globalThis.HuahuoBridge) throw new Error('MOCK_UNAVAILABLE');
  const data = fixture(mode);
  const navigation = { visible: true, title: globalThis.document?.title ?? '' };
  let navBar, closing = false, backAttempted = false;
  let jwt = 'MOCK_ACCESS_TOKEN';
  let dialog, failedOnce = false;

  const bridge = {
    postMessage(raw) {
      if (globalThis.HuahuoBridge !== bridge || closing) return;
      const { requestId, v, action, data: params } = JSON.parse(raw);
      function reply(payload, after) {
        globalThis.queueMicrotask(() => {
          if (globalThis.HuahuoBridge !== bridge) return;
          globalThis.onHuahuoMessage?.({ requestId, v, action, ...payload });
          if (after) globalThis.queueMicrotask(() => {
            if (globalThis.HuahuoBridge === bridge) after();
          });
        });
      }
      const reject = code => reply({ ok: false, error: { code } });
      if (v !== 1) return reject('UNSUPPORTED_VERSION');
      if (![1, 2, 3, 4, 10].includes(action)) return reject('UNSUPPORTED_ACTION');
      if (!params || typeof params !== 'object' || Array.isArray(params)) return reject('INVALID_PARAMS');
      if (action === 1) {
        if (mode === 'auth-timeout') return;
        if (mode === 'logged-out') return reject('AUTH_REQUIRED');
        if (params.reason === 'expired') jwt = 'MOCK_RENEWED_TOKEN';
        const clientHeaders = { clienttype: 'app', clientversion: '1.0.0', timezone: 'Asia/Shanghai', devicename: '' };
        return reply({ ok: true, data: { jwt, clientHeaders } });
      }
      if (action === 2) {
        // 拒绝旧协议的 { assetId }，也不能从资产详情连退两层。
        if (Object.keys(params).length !== 0) return reject('INVALID_PARAMS');
        if (dialog) return reject('BACK_FAILED');
        if (!backAttempted) {
          backAttempted = true;
          if (mode === 'back-timeout') return;
          if (mode === 'back-fail') return reject('BACK_FAILED');
        }
        closing = true;
        return reply({ ok: true, data: {} }, onBack);
      }
      if (Object.keys(params).length !== 1) return reject('INVALID_PARAMS');
      if (action === 3) {
        if (typeof params.visible !== 'boolean') return reject('INVALID_PARAMS');
        if (mode === 'nav-timeout') return;
        if (mode === 'nav-fail') return reject('SET_NAV_FAILED');
        navigation.visible = params.visible;
        navBar?.render();
        return reply({ ok: true, data: {} });
      }
      if (action === 4) {
        if (typeof params.title !== 'string' || !params.title.trim()) return reject('INVALID_PARAMS');
        if (mode === 'title-timeout') return;
        if (mode === 'title-fail') return reject('SET_TITLE_FAILED');
        navigation.title = params.title.trim();
        navBar?.render();
        return reply({ ok: true, data: {} });
      }
      if (typeof params.assetId !== 'string' ||
          !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(params.assetId)) return reject('INVALID_PARAMS');
      const asset = data.assets.get(params.assetId);
      if (!asset || dialog || (mode === 'open-fail' && !failedOnce)) {
        failedOnce = true;
        return reject('OPEN_FAILED');
      }
      dialog = openOriginal(data, asset, refresh => {
        dialog = null;
        reply({ ok: true, data: { refresh } });
      });
    },
  };
  globalThis.HuahuoBridge = bridge;

  // 仅注入到图谱 API。所有分支都在本地返回，从不调用全局 fetch。
  return {
    get navigation() { return { ...navigation }; },
    bindNavigation(setVisible) {
      navBar?.dispose();
      navBar = bindMockNavigation(navigation, setVisible, () => {
        if (dialog || closing || globalThis.HuahuoBridge !== bridge) return;
        closing = true;
        onBack?.();
      });
    },
    showHome,
    async fetch(url, { headers, signal } = {}) {
      const { pathname, searchParams } = new URL(url, globalThis.location.origin);
      if (pathname !== '/api/v1/asset-graph') return failure(404, 'NOT_FOUND');
      await wait(mode === 'timeout' ? 20000 : mode === 'slow' ? 1200 : 100, signal);
      if (mode === 'offline') throw new TypeError('Network unavailable');
      if (new Headers(headers).get('Authorization') !== 'Bearer ' + jwt) return failure(401, 'AUTH_REQUIRED');
      if (mode === 'expired' && jwt === 'MOCK_ACCESS_TOKEN') return failure(401, 'AUTH_SESSION_EXPIRED');
      if (mode === 'replaced') return new Response('', {
        status: 401, headers: { 'WWW-Authenticate': 'Bearer reason="AUTH_SESSION_REPLACED"' },
      });
      if (mode === 'forbidden') return failure(403, 'FORBIDDEN');
      if (mode === 'disabled') return failure(404, 'ASSET_GRAPH_DISABLED');
      if (mode === 'page-fail' && searchParams.has('cursor') && !failedOnce) {
        failedOnce = true;
        return failure(503, 'UNAVAILABLE');
      }
      return graphPage(data, searchParams);
    },
    dispose() {
      if (globalThis.HuahuoBridge === bridge) delete globalThis.HuahuoBridge;
      navBar?.dispose();
      navBar = null;
      dialog?.remove();
      data.assets.clear();
      jwt = null;
    },
  };
}
