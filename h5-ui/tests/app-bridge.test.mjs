import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAppBridge } from '../src/app-bridge.js';

function setup() {
  const requests = [];
  const host = { HuahuoBridge: { postMessage: value => requests.push(JSON.parse(value)) } };
  const bridge = createAppBridge(host);
  return { ...bridge, requests, receive: host.onHuahuoMessage, host };
}

afterEach(() => vi.useRealTimers());

describe('H5 与 App 消息通道 v1', () => {
  it('登录失败后不会自动申请，下一次主动调用仍可获取凭证', async () => {
    const { callApp, requests, receive, dispose } = setup();
    expect(requests).toHaveLength(0);
    const pending = callApp(1);
    expect(requests[0].data).toEqual({ reason: 'init' });
    receive({ ...requests[0], ok: false, error: { code: 'AUTH_REQUIRED' } });
    await expect(pending).rejects.toThrow('AUTH_REQUIRED');
    expect(requests).toHaveLength(1);
    const retry = callApp(1);
    expect(requests[1].requestId).not.toBe(requests[0].requestId);
    receive({ ...requests[1], ok: true, data: { jwt: 'MOCK_ACCESS_TOKEN' } });
    await expect(retry).resolves.toEqual({ jwt: 'MOCK_ACCESS_TOKEN' });
    dispose();
  });

  it('初始化不触发登录，收到不匹配、重复和乱序消息时只按请求编号正确回复', async () => {
    const { requests, callApp, receive } = setup();
    expect(requests).toEqual([]);
    const auth = callApp(1);
    const assetId = '00000000-0000-4000-8000-000000000002';
    const open = callApp(2, { assetId, title: '访谈提纲.pdf' });
    const [first, second] = requests;
    expect(first).toEqual({ v: 1, action: 1, requestId: expect.stringMatching(/^[0-9a-f]{32}$/), data: { reason: 'init' } });
    expect(second).toEqual({ v: 1, action: 2, requestId: expect.any(String), data: { assetId } });
    expect(first.requestId).not.toBe(second.requestId);
    for (const bad of [{ v: 2 }, { action: 2 }, { requestId: 'late' }, { ok: 'true' }]) {
      receive({ ...first, ok: true, ...bad });
    }
    receive({ ...second, ok: true, data: { refresh: false } });
    receive({ ...second, ok: false });
    receive({ ...first, ok: true, data: { jwt: 'MOCK_ACCESS_TOKEN' } });
    await expect(open).resolves.toEqual({ refresh: false });
    await expect(auth).resolves.toEqual({ jwt: 'MOCK_ACCESS_TOKEN' });
  });

  it('凭证等待 20 秒，长时间查看原件不会超时，手动刷新后忽略旧回调', async () => {
    vi.useFakeTimers();
    const { requests, callApp, receive, cancelOpen } = setup();
    const auth = callApp(1, { reason: 'expired' });
    const open = callApp(2, { assetId: 'a' });
    expect(requests[0].data).toEqual({ reason: 'expired' });
    vi.advanceTimersByTime(20000);
    await expect(auth).rejects.toThrow('BRIDGE_TIMEOUT');
    vi.advanceTimersByTime(600000);
    cancelOpen();
    await expect(open).rejects.toThrow('OPEN_CANCELLED');
    receive({ ...requests[1], ok: true, data: { refresh: true } });
    const retry = callApp(2, { assetId: 'a' });
    receive({ ...requests[2], ok: false, error: { code: 'OPEN_FAILED' } });
    await expect(retry).rejects.toThrow('OPEN_FAILED');
  });

  it('通道缺失、发送异常、页面销毁都结束请求且不接受旧回复', async () => {
    const { requests, callApp, receive, dispose, host } = setup();
    const auth = callApp(1);
    host.HuahuoBridge.postMessage = () => { throw new Error(); };
    await expect(callApp(1)).rejects.toThrow('BRIDGE_ERROR');
    delete host.HuahuoBridge;
    await expect(callApp(1)).rejects.toThrow('NO_BRIDGE');
    dispose();
    receive({ ...requests[0], ok: true });
    expect(host.onHuahuoMessage).toBeUndefined();
    await expect(auth).rejects.toThrow('PAGE_CLOSED');
    await expect(callApp(1)).rejects.toThrow('PAGE_CLOSED');
  });
});
