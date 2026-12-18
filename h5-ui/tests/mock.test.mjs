import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createAppBridge } from '../src/app-bridge.js';
import { createGraphApi, mergeFocus } from '../src/graph/api.js';
import { installMock } from '../src/graph/mock.js';

let mock, bridge;
beforeEach(() => {
  vi.stubGlobal('location', new URL('http://127.0.0.1:4174/knowledge-graph'));
  vi.stubGlobal('fetch', vi.fn(() => { throw new Error('模拟模式不应联网'); }));
});
afterEach(() => {
  bridge?.dispose();
  mock?.dispose();
  expect(globalThis.fetch).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});

function start(mode) {
  mock = installMock(mode);
  bridge = createAppBridge();
  return createGraphApi({ callApp: bridge.callApp, fetch: mock.fetch });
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
  expect(data.edges).toEqual([{ sourceId: data.nodes[0].assetId, targetId: data.nodes[1].assetId }]);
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
  const merged = mergeFocus(focus, more);
  expect(merged.edges.every(e => e.sourceId === focusAssetId)).toBe(true);
  expect(merged.edges).toHaveLength(26);
  expect(merged.nodes).toHaveLength(27);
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
