import { afterEach, expect, it, vi } from 'vitest';
import { createAppBridge } from '../src/app-bridge.js';
import { createGraphNavigation } from '../src/graph/navigation.js';

function setup() {
  const button = { hidden: false, disabled: false }, notice = vi.fn(), sent = [];
  const host = { HuahuoBridge: { postMessage: value => sent.push(JSON.parse(value)) } };
  const bridge = createAppBridge(host);
  const navigation = createGraphNavigation(bridge, button, notice);
  const reply = (i, code) => host.onHuahuoMessage({
    ...sent[i], ok: !code, data: {}, error: code ? { code } : undefined,
  });
  return { button, notice, sent, reply, bridge, navigation };
}

afterEach(() => vi.useRealTimers());

it('返回先绑定再隐藏，恢复顶栏时等成功后才移除网页返回入口，过期回调不会反转状态', async () => {
  const { button, sent, reply, navigation } = setup();
  expect(button.onclick).toBeTypeOf('function');
  const hide = navigation.setVisible(false);
  expect(button.hidden).toBe(false);
  reply(0);
  expect(await hide).toBe(true);
  const show = navigation.setVisible(true);
  expect(button.hidden).toBe(false);
  reply(1, 'SET_NAV_FAILED');
  expect(await show).toBe(false);
  expect(button.hidden).toBe(false);
  const first = navigation.setVisible(false), last = navigation.setVisible(true);
  reply(3);
  expect(await last).toBe(true);
  reply(2);
  expect(await first).toBe(false);
  expect(button.hidden).toBe(true);
  expect(sent.map(r => r.data.visible)).toEqual([false, true, false, true]);
});

it('返回不需要登录，等待和受理时连点不重复，失败或超时后只能手动重试', async () => {
  vi.useFakeTimers();
  const { button, notice, sent, reply } = setup();
  const first = button.onclick();
  await button.onclick();
  expect(sent).toHaveLength(1);
  reply(0, 'BACK_FAILED');
  await first;
  expect(notice).toHaveBeenCalledWith('暂时无法返回，请重试');
  expect(button.disabled).toBe(false);
  const timeout = button.onclick();
  await vi.advanceTimersByTimeAsync(5001);
  await timeout;
  expect(notice).toHaveBeenCalledTimes(2);
  expect(button.disabled).toBe(false);
  expect(sent).toHaveLength(2);
  const retry = button.onclick();
  reply(1);
  reply(2);
  await retry;
  await button.onclick();
  expect(button.disabled).toBe(true);
  expect(sent.map(r => [r.action, r.data])).toEqual([[2, {}], [2, {}], [2, {}]]);
});

it('顶栏、标题超时与关闭页面相互独立，退出后不再提示或发请求', async () => {
  vi.useFakeTimers();
  const { button, notice, sent, bridge, navigation } = setup();
  const pending = navigation.setVisible(false);
  navigation.setTitle('知识图谱');
  navigation.setTitle('知识图谱');
  navigation.setTitle('直接关联');
  await vi.advanceTimersByTimeAsync(5001);
  expect(await pending).toBe(false);
  expect(button.hidden).toBe(false);
  const closing = button.onclick();
  navigation.dispose();
  bridge.dispose();
  await closing;
  navigation.setTitle('知识图谱');
  expect(notice).not.toHaveBeenCalled();
  expect(sent.map(r => [r.action, r.data])).toEqual([
    [3, { visible: false }], [4, { title: '知识图谱' }], [4, { title: '直接关联' }], [2, {}],
  ]);
});
