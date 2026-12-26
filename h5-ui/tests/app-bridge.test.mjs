import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAppBridge } from '../src/app-bridge.js';

const assetId = '00000000-0000-4000-8000-000000000002';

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
    const open = callApp(10, { assetId, title: '访谈提纲.pdf' });
    const [first, second] = requests;
    expect(first).toEqual({ v: 1, action: 1, requestId: expect.stringMatching(/^[0-9a-f]{32}$/), data: { reason: 'init' } });
    expect(second).toEqual({ v: 1, action: 10, requestId: expect.any(String), data: { assetId } });
    expect(first.requestId).not.toBe(second.requestId);
    for (const bad of [{ v: 2 }, { action: 2 }, { requestId: 'late' }, { ok: 'true' }]) {
      receive({ ...first, ok: true, ...bad });
    }
    receive({ ...second, action: 2, ok: true, data: {} });
    receive({ ...second, ok: true, data: { refresh: false } });
    receive({ ...second, ok: false });
    receive({ ...first, ok: true, data: { jwt: 'MOCK_ACCESS_TOKEN' } });
    await expect(open).resolves.toEqual({ refresh: false });
    await expect(auth).resolves.toEqual({ jwt: 'MOCK_ACCESS_TOKEN' });
  });

  it('导航和返回不依赖登录，各自只发送约定的字段并保留布尔值', async () => {
    const { requests, callApp, receive } = setup();
    const tasks = [
      callApp(3, { visible: false, title: '忽略' }),
      callApp(4, { title: '  知识图谱  ', visible: true }),
      callApp(3, { visible: true }),
      callApp(2),
    ];
    expect(requests.map(({ v, action, data }) => [v, action, data])).toEqual([
      [1, 3, { visible: false }], [1, 4, { title: '知识图谱' }], [1, 3, { visible: true }], [1, 2, {}],
    ]);
    expect(new Set(requests.map(r => r.requestId)).size).toBe(tasks.length);
    for (const request of requests) receive({ ...request, ok: true, data: {} });
    await expect(Promise.all(tasks)).resolves.toEqual([{}, {}, {}, {}]);
  });

  it.each([
    [2, [null, [], '', 0, { assetId }, { visible: false }]],
    [3, [undefined, null, {}, { visible: 'true' }, { visible: 'false' }, { visible: 0 }, { visible: 1 }]],
    [4, [undefined, null, {}, { title: '' }, { title: '  \t ' }, { title: 1 }]],
    [5, [null, [], { after: null }, { after: { top: 47, bottom: 34 } }, { keyboardViewport: false }, { visibleHeight: 300 }, { keyboardViewport: true, visibleHeight: 300 }]],
    [10, [undefined, null, {}, { assetId: 1 }, { assetId: '' }, { assetId: 'ABCDEF00-0000-4000-8000-000000000002' }]],
  ])('动作 %i 拒绝无效参数，不发送消息', async (action, inputs) => {
    const { requests, callApp } = setup();
    for (const params of inputs) await expect(callApp(action, params)).rejects.toThrow('INVALID_PARAMS');
    expect(requests).toHaveLength(0);
  });

  it('未登记的动作不下发给 App', async () => {
    const { requests, callApp } = setup();
    await expect(callApp(6)).rejects.toThrow('UNSUPPORTED_ACTION');
    expect(requests).toHaveLength(0);
  });

  it('键盘可见高度与安全区共用原有动作，等待值变化沿用长轮询超时', async () => {
    vi.useFakeTimers();
    const { requests, callApp, receive, dispose } = setup();
    const enable = callApp(5, { keyboardViewport: true });
    expect(requests[0].data).toEqual({ keyboardViewport: true });
    receive({ ...requests[0], ok: true, data: { keyboardViewport: true, visibleHeight: 844 } });
    await expect(enable).resolves.toMatchObject({ visibleHeight: 844 });
    const after = { left: 0, right: 0, top: 47, bottom: 34 };
    await expect(callApp(5, { after, visibleHeight: -1 })).rejects.toThrow('INVALID_PARAMS');
    const watch = callApp(5, { after, visibleHeight: 540 });
    expect(requests[1].data).toEqual({ after, visibleHeight: 540 });
    vi.advanceTimersByTime(15000);
    receive({ ...requests[1], ok: true, data: { safeArea: after, visibleHeight: 844 } });
    await expect(watch).resolves.toMatchObject({ visibleHeight: 844 });
    dispose();
  });

  it.each([
    [2, {}, 'BACK_FAILED'], [3, { visible: false }, 'SET_NAV_FAILED'], [4, { title: '直接关联' }, 'SET_TITLE_FAILED'],
  ])('动作 %i 在 5 秒超时，不自动重发，忽略旧回复且允许手动重试', async (action, data, code) => {
    vi.useFakeTimers();
    const { requests, callApp, receive } = setup();
    const task = callApp(action, data);
    vi.advanceTimersByTime(4999);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(1);
    await expect(task).rejects.toThrow('BRIDGE_TIMEOUT');
    expect(requests).toHaveLength(1);
    const retry = callApp(action, data);
    expect(requests[1].requestId).not.toBe(requests[0].requestId);
    receive({ ...requests[0], ok: true, data: {} });
    receive({ ...requests[1], ok: false, error: { code } });
    await expect(retry).rejects.toThrow(code);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('凭证等待 20 秒，长时间查看原件不会超时，手动刷新后忽略旧回调', async () => {
    vi.useFakeTimers();
    const { requests, callApp, receive, cancelOpen } = setup();
    const auth = callApp(1, { reason: 'expired' });
    const open = callApp(10, { assetId });
    expect(requests[0].data).toEqual({ reason: 'expired' });
    vi.advanceTimersByTime(19999);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(1);
    await expect(auth).rejects.toThrow('BRIDGE_TIMEOUT');
    vi.advanceTimersByTime(600000);
    const back = callApp(2);
    cancelOpen();
    receive({ ...requests[1], ok: true, data: { refresh: true } });
    receive({ ...requests[2], ok: true, data: {} });
    await expect(open).rejects.toThrow('OPEN_CANCELLED');
    await expect(back).resolves.toEqual({});
    const retry = callApp(10, { assetId });
    receive({ ...requests[3], ok: false, error: { code: 'OPEN_FAILED' } });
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

it('旧 Android 内核由主页面接收原生消息，重新初始化也只交付一次', async () => {
  const channel = { postMessage: vi.fn() };
  const host = { HuahuoBridge: channel };
  host.top = host;
  const first = createAppBridge(host);
  const handler = channel.onmessage;
  first.dispose();
  const next = createAppBridge(host);
  const pending = next.callApp(1);
  const request = JSON.parse(channel.postMessage.mock.calls[0][0]);
  expect(channel.onmessage).toBe(handler);
  handler({ data: 'invalid' });
  handler({ data: JSON.stringify({ ...request, ok: true, data: { jwt: 'fixture' } }) });
  await expect(pending).resolves.toEqual({ jwt: 'fixture' });
  next.dispose();
});
