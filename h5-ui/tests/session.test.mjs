import { expect, it, vi } from 'vitest';
import { createAppGraphHost } from '../src/graph/host.js';
import { createGraphSession } from '../../shared-ui/asset-graph/session.js';

const [a, b, c] = [1, 2, 3].map(n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0'));

function page(ids, nextCursor = null, focus = null) {
  const edges = focus ? ids.filter(id => id !== focus).map(id => {
    const [sourceId, targetId] = [focus, id].sort();
    return { sourceId, targetId };
  }) : [];
  return {
    scope: focus ? 'focus' : 'overview', nodes: ids.map(assetId => ({ assetId })), edges,
    hasMore: nextCursor !== null, nextCursor,
  };
}

async function setup(first = page([a, b], 'overview+/=')) {
  const api = { load: vi.fn().mockResolvedValueOnce(first), clear: vi.fn() };
  const bridge = { callApp: vi.fn(), cancelOpen: vi.fn(), dispose: vi.fn() };
  const ui = {
    present: vi.fn(), notice: vi.fn(), error: vi.fn(), busy: vi.fn(), waiting: vi.fn(),
    snapshot: vi.fn(() => ({ scale: 1.7, cx: 23, cy: 19 })),
  };
  const session = createGraphSession(api, createAppGraphHost(bridge), ui);
  await session.refresh();
  expect(api.load).toHaveBeenCalledOnce();
  return { api, bridge, ui, session };
}

it('Web 详情支持同步打开与编辑后刷新，不显示 App 专属提示', async () => {
  const api = { load: vi.fn().mockResolvedValue(page([a])), clear: vi.fn() };
  const host = { onAssetOpen: vi.fn().mockReturnValueOnce(undefined).mockResolvedValueOnce({ refresh: true }) };
  const ui = {
    present: vi.fn(), notice: vi.fn(), error: vi.fn(), busy: vi.fn(), waiting: vi.fn(), snapshot: vi.fn(),
  };
  const session = createGraphSession(api, host, ui);
  await session.refresh();
  await session.open(a);
  expect(ui.notice).not.toHaveBeenCalled();
  expect(api.load).toHaveBeenCalledOnce();
  await session.open(a);
  expect(host.onAssetOpen.mock.calls).toEqual([[a], [a]]);
  expect(api.load).toHaveBeenCalledTimes(2);
  api.load.mockRejectedValueOnce(new Error('AUTH_REQUIRED'));
  await session.refresh();
  expect(ui.error).toHaveBeenCalledWith('请先登录');
  session.dispose();
});

it.each([[[]], [[b]]])('全景只保留最新可见的首屏资产 %j', async ids => {
  const {api,bridge,ui,session}=await setup();
  api.load.mockResolvedValueOnce({...page([a,b]),nodesTruncated:true});
  api.topology=vi.fn().mockResolvedValue({ids,priorities:new Uint8Array()});
  await session.refresh();
  const full=ui.present.mock.lastCall[0];
  expect(full.nodes.map(node=>node.assetId)).toEqual(ids);
  expect([...full.metadata.keys()]).toEqual(ids);
  await session.open(a);
  expect(bridge.callApp).not.toHaveBeenCalled();
});

it('首批标题可供搜索，等待全图期间不展示局部图，保留提前选中的资产', async () => {
  const {api,ui,session} = await setup();
  const first = {...page([a,b]),nodesTruncated:true};
  const pending = Promise.withResolvers();
  api.load.mockResolvedValueOnce(first);
  api.topology = vi.fn(() => pending.promise);
  ui.prepareOverview = vi.fn(() => true);
  ui.present.mockClear();
  await session.refresh();
  expect(ui.prepareOverview).toHaveBeenCalledWith(first);
  expect(ui.present).not.toHaveBeenCalled();
  ui.snapshot.mockReturnValue({selectedId:c});
  const topology = {ids:[a,b,c],priorities:new Uint8Array()};
  pending.resolve(topology);
  await pending.promise;
  expect(ui.present).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({topology}),null,{selectedId:c});
});

it('全景排队超过一秒先呈现局部图，随后平滑交接全景',async()=>{
  vi.useFakeTimers();
  try{
    const {api,ui,session}=await setup();
    const first={...page([a,b]),nodesTruncated:true};
    const pending=Promise.withResolvers();
    api.load.mockResolvedValueOnce(first);
    api.topology=vi.fn(()=>pending.promise);
    ui.prepareOverview=vi.fn(()=>true);
    ui.present.mockClear();
    await session.refresh();
    expect(ui.present).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(ui.present).toHaveBeenCalledExactlyOnceWith(first,null,ui.snapshot());
    const topology={ids:[a,b,c],priorities:new Uint8Array()};
    pending.resolve(topology);
    await pending.promise;
    expect(ui.present).toHaveBeenLastCalledWith(expect.objectContaining({topology}),null,ui.snapshot());
  }finally{vi.useRealTimers();}
});

it.each(['GRAPH_TIMEOUT','FORBIDDEN'])('全图失败后只在授权仍有效时回退到局部图 %s', async code => {
  const {api,ui,session} = await setup();
  const first = {...page([a,b]),edgesTruncated:true};
  api.load.mockResolvedValueOnce(first);
  api.topology = vi.fn().mockRejectedValue(new Error(code));
  ui.prepareOverview = vi.fn(() => true);
  ui.present.mockClear();
  await session.refresh();
  await Promise.resolve();
  if (code === 'FORBIDDEN') {
    expect(ui.present).not.toHaveBeenCalled();
    expect(api.clear).toHaveBeenCalledOnce();
    expect(ui.error).toHaveBeenCalledWith('暂无权限');
  } else {
    expect(ui.present).toHaveBeenCalledExactlyOnceWith(first,null,ui.snapshot());
    expect(api.clear).not.toHaveBeenCalled();
  }
});

it('末页没有下一页时，继续按局部图展示', async () => {
  const {api,ui,session} = await setup();
  api.load.mockResolvedValueOnce({...page([c]),nodesTruncated:false});
  await session.more();
  expect(ui.present.mock.lastCall[0]).toMatchObject({hasMore:false,nodesTruncated:true});
});

it('翻页失败保留概览，重试替换本页，刷新沿用请求游标', async () => {
  const { api, ui, session } = await setup();
  const second = page([c], 'next');
  api.load.mockRejectedValueOnce(new Error('GRAPH_TIMEOUT')).mockResolvedValue(second);
  await session.more();
  expect(ui.present).toHaveBeenCalledOnce();
  expect(ui.error).not.toHaveBeenCalled();
  const retry = ui.notice.mock.lastCall[1];
  await retry();
  expect(ui.present.mock.lastCall[0]).toEqual(second);
  await session.refresh();
  expect(api.load.mock.calls.map(([q]) => q.cursor)).toEqual([null, 'overview+/=', 'overview+/=', 'overview+/=']);
});

it('关联逐页读取，换中心清空游标，返回恢复概览和视角', async () => {
  const overview = page([a, b]);
  const { api, bridge, ui, session } = await setup(overview);
  const camera = { scale: 2, cx: 45, cy: 18 };
  ui.snapshot.mockClear().mockReturnValueOnce(camera);
  api.load.mockResolvedValueOnce(page([a, b], 'more', a))
    .mockResolvedValueOnce(page([a, b, c], 'next', a))
    .mockResolvedValueOnce(page([b, c], null, b));
  await session.focus(a);
  await session.focus(a);
  await session.more();
  expect(ui.present.mock.lastCall[0]).toEqual(page([a, b, c], 'next', a));
  await session.focus(b);
  await session.back();
  expect(bridge.callApp).not.toHaveBeenCalled();
  expect(api.load.mock.calls.map(([q]) => [q.focusAssetId, q.cursor])).toEqual([
    [null, null], [a, null], [a, 'more'], [b, null],
  ]);
  expect(ui.present.mock.calls.filter(([, focus]) => focus === null)).toHaveLength(1);
  expect(ui.snapshot).toHaveBeenCalledTimes(1);
});

it('快速切换中心及退出会取消请求，迟到的成功和失败都不能改变界面', async () => {
  const { api, bridge, ui, session } = await setup();
  const stale = Promise.withResolvers(), closed = Promise.withResolvers();
  const focusB = page([a, b], null, b);
  api.load.mockReturnValueOnce(stale.promise).mockResolvedValueOnce(focusB).mockReturnValueOnce(closed.promise);
  const first = session.focus(a);
  await session.focus(b);
  expect(api.load.mock.calls[1][0].signal.aborted).toBe(true);
  stale.resolve(page([a], null, a));
  await first;
  expect(ui.present.mock.lastCall[0]).toEqual(focusB);
  const last = session.refresh();
  session.dispose();
  expect(api.load.mock.lastCall[0].signal.aborted).toBe(true);
  closed.reject(new Error('AUTH_REQUIRED'));
  await last;
  expect(ui.error).not.toHaveBeenCalled();
  expect(ui.present).toHaveBeenCalledTimes(2);
  expect(bridge.dispose).toHaveBeenCalledOnce();
  expect(api.clear).toHaveBeenCalledOnce();
});

it('打开原件只传资产 ID，连点不重复，失败解锁，未修改不刷新', async () => {
  const { bridge, api, ui, session } = await setup();
  bridge.callApp.mockRejectedValueOnce(new Error('OPEN_FAILED')).mockResolvedValue({ refresh: false });
  await session.open(c);
  await Promise.all([session.open(a), session.open(a), session.open(b)]);
  expect(bridge.callApp.mock.calls).toEqual([[10, { assetId: a }]]);
  expect(ui.notice).toHaveBeenCalledWith('资产暂时无法打开');
  expect(ui.waiting).toHaveBeenLastCalledWith(false);
  await session.open(b);
  expect(bridge.callApp.mock.calls).toEqual([[10, { assetId: a }], [10, { assetId: b }]]);
  expect(api.load).toHaveBeenCalledOnce();
});

it('当前图外只允许打开用户选中的搜索结果，关闭卡片即失效，也不自动查关联', async () => {
  const { bridge, api, session, ui } = await setup(page([a]));
  ui.searchResultId = vi.fn().mockReturnValue(b);
  bridge.callApp.mockResolvedValue({ refresh:false });
  await session.open(c);
  await session.open(b);
  ui.searchResultId.mockReturnValue(undefined);
  await session.open(b);
  expect(bridge.callApp.mock.calls).toEqual([[10,{assetId:b}]]);
  expect(api.load).toHaveBeenCalledOnce();
});

it('原件修改后从当前中心第一页刷新，返回概览也重新读取', async () => {
  const { bridge, api, ui, session } = await setup();
  const updated = page([a], null, a);
  api.load.mockResolvedValueOnce(page([a, b], 'more', a)).mockResolvedValueOnce(page([a, c], null, a))
    .mockResolvedValueOnce(updated).mockResolvedValueOnce(page([a]));
  await session.focus(a);
  await session.more();
  const camera = { scale: 2.4, cx: 0, cy: 20 };
  ui.snapshot.mockReturnValueOnce(camera);
  bridge.callApp.mockResolvedValue({ refresh: true });
  await session.open(c);
  expect(api.load.mock.lastCall[0]).toMatchObject({ focusAssetId: a, cursor: null });
  expect(ui.present).toHaveBeenLastCalledWith(updated, a, camera);
  await session.back();
  expect(bridge.callApp.mock.calls).toEqual([[10, { assetId: c }]]);
  expect(api.load.mock.lastCall[0]).toMatchObject({ focusAssetId: null, cursor: null });
  expect(ui.present.mock.lastCall[0]).toEqual(page([a]));
});

it('手动刷新解除原件等待，旧回调不会重发或干扰新请求', async () => {
  const { bridge, api, session } = await setup();
  const late = Promise.withResolvers();
  api.load.mockResolvedValue(page([a]));
  bridge.callApp.mockReturnValueOnce(late.promise).mockResolvedValue({ refresh: false });
  const first = session.open(a);
  await session.refresh();
  expect(bridge.cancelOpen).toHaveBeenCalledOnce();
  await session.open(a);
  late.resolve({ refresh: true });
  await first;
  expect(bridge.callApp).toHaveBeenCalledTimes(2);
  expect(api.load).toHaveBeenCalledTimes(2);
});

it('中心被删除后提示并允许刷新原概览页', async () => {
  const { api, ui, session } = await setup();
  api.load.mockResolvedValueOnce(page([c])).mockResolvedValueOnce(page([c], null, c))
    .mockRejectedValueOnce(new Error('CONTENT_ASSET_NOT_FOUND')).mockResolvedValueOnce(page([]));
  await session.more();
  await session.focus(c);
  await session.refresh();
  const [message, back] = ui.error.mock.lastCall;
  expect(message).toBe('资产已不可见');
  await back();
  expect(api.load.mock.lastCall[0]).toMatchObject({ focusAssetId: null, cursor: 'overview+/=' });
  expect(ui.present.mock.lastCall[0].nodes).toHaveLength(0);
});

it.each([
  ['AUTH_SESSION_REPLACED', '账号已在其他设备登录，请返回 App 重新登录'],
  ['AUTH_REQUIRED', '请返回 App 确认登录'],
  ['FORBIDDEN', '暂无权限'],
  ['ASSET_GRAPH_DISABLED', '知识图谱暂未开放'],
  ['NO_BRIDGE', '请在花火 App 内打开'],
])('%s 终止原图展示，不保留可操作的旧资产', async (code, message) => {
  const { api, bridge, ui, session } = await setup();
  api.load.mockRejectedValueOnce(new Error(code));
  await session.more();
  expect(ui.error).toHaveBeenCalledWith(message);
  expect(api.clear).toHaveBeenCalledOnce();
  await session.open(a);
  expect(bridge.callApp).not.toHaveBeenCalled();
  expect(api.load).toHaveBeenCalledTimes(2);
});


it('首批关联尚未返回就收起抽屉，保留可操作的原球面并取消旧请求', async () => {
  const {api,bridge,ui,session} = await setup(page([a,b]));
  const pending = Promise.withResolvers();
  api.load.mockReturnValueOnce(pending.promise);
  const loading = session.focus(a);
  await session.back();
  expect(api.load.mock.lastCall[0].signal.aborted).toBe(true);
  pending.resolve(page([a,b],null,a));
  await loading;
  expect(ui.present).toHaveBeenCalledOnce();
  bridge.callApp.mockResolvedValue({refresh:false});
  await session.open(b);
  expect(bridge.callApp).toHaveBeenCalledWith(10,{assetId:b});
});

it('原件修改后按游标恢复之前浏览过的页，保留滚动位置', async () => {
  const {api,bridge,ui,session} = await setup(page([a]));
  const first = {...page([a,b],'next',a),relatedAssetCount:2};
  const last = page([a,c],null,a);
  api.load.mockResolvedValueOnce(first).mockResolvedValueOnce(last);
  await session.focus(a);
  await session.more();
  ui.snapshot.mockReturnValue({drawer:{loaded:2, scrollTop:650}});
  api.load.mockResolvedValueOnce(first).mockResolvedValueOnce(last);
  bridge.callApp.mockResolvedValueOnce({refresh:true});
  await session.open(c);
  expect(bridge.callApp).toHaveBeenCalledWith(10,{assetId:c});
  expect(ui.present.mock.lastCall).toEqual([
    expect.objectContaining({nodes:[...first.nodes,last.nodes[1]], relatedAssetCount:2}),a,ui.snapshot(),
  ]);
});

it('抽屉加载时全景就绪，收起才展示新全景并沿用原选点', async () => {
  const {api,ui,session} = await setup();
  const topology = Promise.withResolvers(), detail = Promise.withResolvers();
  const partial = {...page([a,b]),nodesTruncated:true};
  api.topology = vi.fn(() => topology.promise);
  api.load.mockResolvedValueOnce(partial).mockReturnValueOnce(detail.promise);
  ui.prepareOverview = vi.fn(() => true);
  await session.refresh();
  ui.present.mockClear();
  ui.snapshot.mockReturnValue({selectedId:b});
  const loading = session.focus(b);
  topology.resolve({ids:[a,b,c],priorities:new Uint8Array()});
  await topology.promise;
  expect(ui.present).not.toHaveBeenCalled();
  await session.back();
  expect(ui.present).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({topology:await topology.promise}),null,{selectedId:b});
  detail.resolve(page([b],null,b));
  await loading;
  expect(ui.present).toHaveBeenCalledOnce();
});

it('旧全图保留至新布局就绪，连点合并，按提交瞬间的视角更新，成功后冷却十秒',async()=>{
  vi.useFakeTimers();
  try {
    const first={...page([a]),owner:'account',topology:{ids:[a,b],owner:'account'}};
    const {api,ui,session}=await setup(first);
    const data=Promise.withResolvers(),layout=Promise.withResolvers();
    ui.prepareRefresh=vi.fn(()=>layout.promise);
    api.load.mockResolvedValue({...page([b]),owner:'account',nodesTruncated:true});
    api.topology=vi.fn(()=>data.promise);
    const request=session.refresh();
    expect(session.refresh()).toBe(request);
    await vi.advanceTimersByTimeAsync(1300);
    expect(ui.present).toHaveBeenCalledOnce();
    data.resolve({ids:[b,c],priorities:new Uint8Array(),owner:'account'});
    await vi.advanceTimersByTimeAsync(0);
    expect(ui.prepareRefresh).toHaveBeenCalledOnce();
    expect(ui.present).toHaveBeenCalledOnce();
    expect(session.refresh()).toBe(request);
    ui.snapshot.mockReturnValue({selectedId:b,camera:{scale:4.2}});
    layout.resolve();
    expect(await request).toEqual({ok:true,added:1});
    expect(ui.present.mock.lastCall[2]).toMatchObject({selectedId:b,additions:new Set([c]),camera:{scale:4.2}});
    await vi.advanceTimersByTimeAsync(9999);
    expect(await session.refresh()).toEqual({ok:true});
    expect(api.topology).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(await session.refresh()).toEqual({ok:true,added:0});
    expect(api.topology).toHaveBeenCalledTimes(2);
  } finally { vi.useRealTimers(); }
});

it.each(['topology','layout'])('刷新失败保留原球，%s 失败可立即重试，原件修改也可跳过冷却',async failure=>{
  const {api,ui,bridge,session}=await setup({...page([a,b]),owner:'one'});
  ui.prepareRefresh=vi.fn();
  api.load.mockResolvedValue({...page([a]),owner:'one',nodesTruncated:true});
  api.topology=vi.fn().mockResolvedValue({ids:[a,b,c],priorities:new Uint8Array(),owner:'one'});
  (failure==='layout'?ui.prepareRefresh:api.topology).mockRejectedValueOnce(new Error('GRAPH_TIMEOUT'));
  expect(await session.refresh()).toEqual({ok:false});
  expect(ui.notice).toHaveBeenCalledWith('刷新失败，请稍后重试');
  expect(ui.present).toHaveBeenCalledOnce();
  expect(await session.refresh()).toEqual({ok:true,added:1});
  bridge.callApp.mockResolvedValueOnce({refresh:true});
  await session.open(a);
  expect(api.topology).toHaveBeenCalledTimes(3);
});

it('首批局部、无账号和不同账号均不能报新增，跨账号清空旧内容',async()=>{
  for(const first of [{...page([a]),owner:'one',nodesTruncated:true},page([a])]){
    const {api,ui,session}=await setup(first);
    ui.prepareRefresh=vi.fn();
    api.load.mockResolvedValueOnce({...page([a,b]),owner:'one'});
    expect(await session.refresh()).toEqual({ok:true,added:0});
    api.load.mockResolvedValueOnce({...page([c]),owner:'two'});
    expect(await session.refresh({force:true})).toEqual({ok:false});
    expect(api.clear).toHaveBeenCalledOnce();
    expect(ui.error).toHaveBeenCalledWith('请返回 App 确认登录');
  }
});

it('刷新过程中打开关联抽屉或退出，迟到布局不能替换当前内容',async()=>{
  for(const leave of [true,false]){
    const {api,ui,session}=await setup(page([a,b]));
    const pending=Promise.withResolvers();
    ui.prepareRefresh=vi.fn(()=>pending.promise);
    api.load.mockResolvedValueOnce(page([b,c])).mockResolvedValueOnce(page([a,b],null,a));
    const updating=session.refresh();
    await Promise.resolve();
    if(leave)session.dispose();
    else await session.focus(a);
    expect(ui.prepareRefresh.mock.calls[0][1].aborted).toBe(true);
    pending.resolve();
    await updating;
    expect(ui.present.mock.calls.filter(([,focus])=>focus===null)).toHaveLength(1);
    expect(ui.notice).not.toHaveBeenCalled();
  }
});
