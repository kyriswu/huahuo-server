import { afterEach, expect, it, vi } from 'vitest';
import { createAppBridge } from '../src/app-bridge.js';
import { applyPageSafeArea, createPageNavigation } from '../src/page-nav.js';

const portrait = { left: 0, top: 54, right: 0, bottom: 24 };
const landscape = { left: 50, top: 0, right: 0, bottom: 15 };

function setup() {
  const button = { hidden: false, disabled: false }, notice = vi.fn(), applied = vi.fn(), sent = [];
  const appliedHeight = vi.fn();
  const host = { HuahuoBridge: { postMessage: value => sent.push(JSON.parse(value)) } };
  const bridge = createAppBridge(host);
  const navigation = createPageNavigation(bridge, button, notice, applied, appliedHeight);
  const reply = (i, code, data = {}) => host.onHuahuoMessage({
    ...sent[i], ok: !code, data, error: code ? { code } : undefined,
  });
  return { button, notice, applied, appliedHeight, sent, reply, bridge, navigation };
}

afterEach(() => vi.useRealTimers());

it('全屏容器写入四边安全区并在恢复原生导航时清除预留距离', () => {
  const values = {};
  const container = { style: { setProperty: (name, value) => { values[name] = value; } } };
  applyPageSafeArea(container, { ...portrait, top: 53.5 });
  expect(values).toEqual({
    '--app-host-top': '54px', '--app-host-right': '0px',
    '--app-host-bottom': '24px', '--app-host-left': '0px',
  });
  applyPageSafeArea(container, landscape);
  expect(values['--app-host-top']).toBe('0px');
  expect(values['--app-host-left']).toBe('50px');
  applyPageSafeArea(container, null);
  expect(Object.values(values)).toEqual(Array(4).fill('0px'));
});

it('先应用安全区再隐藏顶栏，持续更新四边距离，恢复后忽略旧安全区', async () => {
  vi.useFakeTimers();
  const { button, applied, sent, reply, bridge, navigation } = setup();
  expect(button.onclick).toBeTypeOf('function');
  const hide = navigation.setVisible(false);
  expect(button.hidden).toBe(true);
  expect(sent[0]).toMatchObject({ action: 5, data: {} });
  reply(0, null, { safeArea: portrait });
  await Promise.resolve();
  expect(applied).toHaveBeenLastCalledWith(portrait);
  expect(button.hidden).toBe(false);
  expect(sent[1]).toMatchObject({ action: 3, data: { visible: false } });
  reply(1);
  expect(await hide).toBe(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(sent[2]).toMatchObject({ action: 5, data: { after: portrait } });
  reply(2, null, { safeArea: landscape });
  await vi.advanceTimersByTimeAsync(1);
  expect(applied).toHaveBeenLastCalledWith(landscape);
  expect(sent[3]).toMatchObject({ action: 5, data: { after: landscape } });

  const show = navigation.setVisible(true);
  expect(button.hidden).toBe(false);
  reply(4, 'SET_NAV_FAILED');
  expect(await show).toBe(false);
  expect(button.hidden).toBe(false);
  const restore = navigation.setVisible(true);
  reply(5);
  expect(await restore).toBe(true);
  expect(button.hidden).toBe(true);
  expect(applied).toHaveBeenLastCalledWith(null);
  reply(3, null, { safeArea: portrait });
  await vi.advanceTimersByTimeAsync(1000);
  expect(applied).toHaveBeenLastCalledWith(null);
  expect(sent).toHaveLength(6);
  navigation.dispose();
  bridge.dispose();
});

it('旧 App 无安全区能力或结果无效时保留原生返回及标题', async () => {
  const { button, applied, sent, reply, navigation, bridge } = setup();
  const first = navigation.setVisible(false);
  reply(0, 'UNSUPPORTED_ACTION');
  expect(await first).toBe(false);
  const second = navigation.setVisible(false);
  reply(1, null, { safeArea: { top: 10 } });
  expect(await second).toBe(false);
  expect(button.hidden).toBe(true);
  expect(applied).not.toHaveBeenCalled();
  expect(sent.map(r => r.action)).toEqual([5, 5]);
  navigation.dispose();
  bridge.dispose();
});

it('先协商键盘可见区域再全屏，窗口高度变化与安全区通过同一请求交付', async () => {
  vi.useFakeTimers();
  const { sent, reply, navigation, applied, appliedHeight, bridge } = setup();
  const hide = navigation.setVisible(false);
  reply(0, null, { safeArea: portrait, keyboardViewport: true, visibleHeight: 844 });
  await Promise.resolve();
  expect(sent[1]).toMatchObject({ action: 5, data: { keyboardViewport: true } });
  reply(1, null, { safeArea: portrait, keyboardViewport: true, visibleHeight: 844 });
  await Promise.resolve();
  expect(appliedHeight).toHaveBeenLastCalledWith(844);
  expect(sent[2]).toMatchObject({ action: 3, data: { visible: false } });
  reply(2);
  expect(await hide).toBe(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(sent[3]).toMatchObject({ action: 5, data: { after: portrait, visibleHeight: 844 } });
  reply(3, null, { safeArea: portrait, keyboardViewport: true, visibleHeight: 540 });
  await vi.advanceTimersByTimeAsync(1);
  expect(appliedHeight).toHaveBeenLastCalledWith(540);
  expect(applied).toHaveBeenCalledTimes(1);
  expect(sent[4]).toMatchObject({ action: 5, data: { after: portrait, visibleHeight: 540 } });
  reply(4, null, { safeArea: landscape, keyboardViewport: true, visibleHeight: 170 });
  await vi.advanceTimersByTimeAsync(1);
  expect(appliedHeight).toHaveBeenLastCalledWith(170);
  expect(applied).toHaveBeenLastCalledWith(landscape);
  const show = navigation.setVisible(true);
  const last = sent.length - 1;
  reply(last);
  expect(await show).toBe(true);
  expect(appliedHeight).toHaveBeenLastCalledWith(null);
  navigation.dispose();
  bridge.dispose();
});

it('从原生详情返回后重新协商可见区域，不等待被丢弃的旧长轮询', async () => {
  vi.useFakeTimers();
  const { sent, reply, navigation, appliedHeight, bridge } = setup();
  const initial = { safeArea: portrait, keyboardViewport: true, visibleHeight: 844 };
  const hide = navigation.setVisible(false);
  reply(0, null, initial);
  await Promise.resolve();
  reply(1, null, initial);
  await Promise.resolve();
  reply(2);
  expect(await hide).toBe(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(sent[3]).toMatchObject({ action: 5, data: { after: portrait, visibleHeight: 844 } });
  const returned = navigation.refreshViewport();
  expect(sent[4]).toMatchObject({ action: 5, data: {} });
  reply(4, null, initial);
  await Promise.resolve();
  reply(5, null, initial);
  await Promise.resolve();
  reply(6);
  await returned;
  await vi.advanceTimersByTimeAsync(0);
  expect(sent[7]).toMatchObject({ action: 5, data: { after: portrait, visibleHeight: 844 } });
  reply(3, null, { ...initial, visibleHeight: 200 });
  await Promise.resolve();
  expect(appliedHeight).toHaveBeenLastCalledWith(844);
  reply(7, null, { ...initial, visibleHeight: 510 });
  await vi.advanceTimersByTimeAsync(1);
  expect(appliedHeight).toHaveBeenLastCalledWith(510);
  navigation.dispose();
  bridge.dispose();
});

it('过期安全区读取不会再次隐藏原生导航栏', async () => {
  const { button, sent, reply, navigation, bridge } = setup();
  const first = navigation.setVisible(false);
  const last = navigation.setVisible(true);
  reply(1);
  expect(await last).toBe(true);
  reply(0, null, { safeArea: portrait });
  expect(await first).toBe(false);
  expect(button.hidden).toBe(true);
  expect(sent.map(r => r.action)).toEqual([5, 3]);
  navigation.dispose();
  bridge.dispose();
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
  expect(button.hidden).toBe(true);
  const closing = button.onclick();
  navigation.dispose();
  bridge.dispose();
  await closing;
  navigation.setTitle('知识图谱');
  expect(notice).not.toHaveBeenCalled();
  expect(sent.map(r => [r.action, r.data])).toEqual([
    [5, {}], [4, { title: '知识图谱' }], [4, { title: '直接关联' }], [2, {}],
  ]);
});
