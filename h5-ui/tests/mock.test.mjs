import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createAppBridge } from '../src/app-bridge.js';
import { createAppGraphHost } from '../src/graph/host.js';
import { createGraphApi } from '../../shared-ui/asset-graph/api.js';
import { installMock } from '../src/graph/mock.js';

let mock, bridge;
beforeEach(() => {
  vi.stubGlobal('location', new URL('http://127.0.0.1:4174/knowledge-graph'));
  vi.stubGlobal('fetch', vi.fn(() => { throw new Error('模拟模式不应联网'); }));
});
afterEach(() => {
  bridge?.dispose();
  mock?.dispose();
  vi.useRealTimers();
  expect(globalThis.fetch).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});

function start(mode, onBack) {
  mock = installMock(mode, onBack);
  bridge = createAppBridge();
  return createGraphApi({ ...createAppGraphHost(bridge), fetch: mock.fetch });
}

it('只有显式开启的本机开发模拟才能安装，不覆盖真实通道', () => {
  expect(() => installMock('')).toThrow('MOCK_UNAVAILABLE');
  vi.stubGlobal('location', new URL('https://example.com/knowledge-graph'));
  expect(() => installMock('1')).toThrow('MOCK_UNAVAILABLE');
  vi.stubGlobal('location', new URL('http://localhost/knowledge-graph'));
  vi.stubGlobal('HuahuoBridge', {});
  expect(() => installMock('sample')).toThrow('MOCK_UNAVAILABLE');
});

it('文档样例经通道和图谱 API 可读取两份资产和一条关联', async () => {
  const data = await start('sample').load();
  expect(data.nodes.map(n => n.title)).toEqual(['访谈笔记', '访谈提纲.pdf']);
  expect(data.edges).toEqual([{ sourceId: data.nodes[0].assetId, targetId: data.nodes[1].assetId, displayPriority: 2 }]);
  expect(data.hasMore).toBe(false);
  expect(data.nextCursor).toBeNull();
});

it('概览和关联使用不同的游标，关联每页保留中心且连线不重复', async () => {
  const { load } = start('1');
  const first = await load();
  const second = await load({ cursor: first.nextCursor });
  expect(first.nodes).toHaveLength(100);
  expect(second.nodes[0].assetId).not.toBe(first.nodes[0].assetId);
  const focusAssetId = first.nodes[0].assetId;
  const focus = await load({ focusAssetId });
  const more = await load({ focusAssetId, cursor: focus.nextCursor });
  expect(focus.nodes).toHaveLength(21);
  expect(more.nodes[0].assetId).toBe(focusAssetId);
  expect(more.nextCursor).toBeNull();
  expect([...focus.edges,...more.edges].every(e => e.sourceId === focusAssetId)).toBe(true);
  expect(focus.edges.length+more.edges.length).toBe(26);
  expect(more.nodes).toHaveLength(7);
});

it('凭证过期仅更新一次，翻页沿用新凭证', async () => {
  const api = start('expired');
  const send = vi.spyOn(globalThis.HuahuoBridge, 'postMessage');
  const first = await api.load();
  await api.load({ cursor: first.nextCursor });
  expect(send.mock.calls.map(([message]) => JSON.parse(message).data.reason)).toEqual(['init', 'expired']);
});

it.each([
  ['replaced', 'AUTH_SESSION_REPLACED'],
  ['forbidden', 'FORBIDDEN'],
  ['disabled', 'ASSET_GRAPH_DISABLED'],
  ['logged-out', 'AUTH_REQUIRED'],
])('模拟 %s 时停止申请并返回正确错误', async (mode, code) => {
  const api = start(mode);
  const send = vi.spyOn(globalThis.HuahuoBridge, 'postMessage');
  await expect(api.load()).rejects.toThrow(code);
  expect(send).toHaveBeenCalledOnce();
});

it('慢请求可随页面退出取消', async () => {
  mock = installMock('slow');
  const controller = new globalThis.AbortController();
  const loading = mock.fetch('/api/v1/asset-graph', { signal: controller.signal });
  controller.abort();
  await expect(loading).rejects.toMatchObject({ name: 'AbortError' });
});

it('模拟导航栏只按目标状态显隐，标题按纯文本保留，重新进入恢复默认值', async () => {
  vi.stubGlobal('document', { title: '默认标题' });
  start('logged-out');
  for (let i = 0; i < 2; i++) await bridge.callApp(3, { visible: false });
  await bridge.callApp(4, { title: '  <直接关联>  ' });
  expect(mock.navigation).toEqual({ visible: false, title: '<直接关联>' });
  await bridge.callApp(3, { visible: true });
  expect(mock.navigation).toEqual({ visible: true, title: '<直接关联>' });
  bridge.dispose();
  mock.dispose();
  start('1');
  expect(mock.navigation).toEqual({ visible: true, title: '默认标题' });
});

it('旧版动作 2 带资产 ID 时禁止关闭，拒绝无效操作和多余参数', async () => {
  const back = vi.fn();
  mock = installMock('1', back);
  const receive = vi.fn();
  vi.stubGlobal('onHuahuoMessage', receive);
  const original = mock.navigation;
  const invalid = [
    [2, { assetId: '00000000-0000-4000-8000-000000000001' }], [2, []], [2, null], [2, undefined],
    [3, { visible: 1 }], [3, { visible: 'false' }], [3, { visible: false, title: '标题' }],
    [4, { title: '  ' }], [4, { title: 1 }], [4, { title: '标题', visible: true }],
    [10, { assetId: 'bad' }], [10, {}], [5, { after: null }], [6, {}, 'UNSUPPORTED_ACTION'],
  ];
  for (const [index, [action, data, code = 'INVALID_PARAMS']] of invalid.entries()) {
    const request = { v: 1, requestId: String(index), action };
    globalThis.HuahuoBridge.postMessage(JSON.stringify({ ...request, data }));
    await Promise.resolve();
    expect(receive).toHaveBeenLastCalledWith({ ...request, ok: false, error: { code } });
  }
  expect(back).not.toHaveBeenCalled();
  expect(mock.navigation).toEqual(original);
});

it.each([
  ['back-fail', 2, {}, 'BACK_FAILED'],
  ['back-timeout', 2, {}, 'BRIDGE_TIMEOUT'],
  ['nav-fail', 3, { visible: false }, 'SET_NAV_FAILED'],
  ['nav-timeout', 3, { visible: false }, 'BRIDGE_TIMEOUT'],
  ['title-fail', 4, { title: '新标题' }, 'SET_TITLE_FAILED'],
  ['title-timeout', 4, { title: '新标题' }, 'BRIDGE_TIMEOUT'],
])('%s 保持页面可用，手动返回时先回复后关闭，重复操作只关闭一次', async (mode, action, data, code) => {
  vi.useFakeTimers();
  const back = vi.fn();
  const api = start(mode, back);
  const original = mock.navigation;
  const result = bridge.callApp(action, data);
  if (mode.endsWith('-timeout')) vi.advanceTimersByTime(5000);
  await expect(result).rejects.toThrow(code);
  vi.useRealTimers();
  expect(back).not.toHaveBeenCalled();
  expect(mock.navigation).toEqual(original);
  await expect(api.load()).resolves.toMatchObject({ scope: 'overview' });
  const close = bridge.callApp(2);
  globalThis.HuahuoBridge.postMessage(JSON.stringify({ v: 1, requestId: 'duplicate', action: 2, data: {} }));
  expect(await close).toEqual({});
  expect(back).not.toHaveBeenCalled();
  await Promise.resolve();
  expect(back).toHaveBeenCalledOnce();
});

it('动作 10 在资产返回时才回调，查看原件期间不能关闭图谱', async () => {
  const input = {};
  const dialog = { setAttribute() {}, querySelector: () => input, showModal() {}, remove() {} };
  vi.stubGlobal('document', { createElement: () => dialog, body: { append() {} } });
  const back = vi.fn();
  const api = start('sample', back);
  const { assetId } = (await api.load()).nodes[0];
  const open = bridge.callApp(10, { assetId });
  await expect(bridge.callApp(2)).rejects.toThrow('BACK_FAILED');
  input.value = '更新后的标题';
  dialog.returnValue = 'save';
  dialog.onclose();
  await expect(open).resolves.toEqual({ refresh: true });
  expect((await api.load()).nodes[0].title).toBe('更新后的标题');
  expect(back).not.toHaveBeenCalled();
});
