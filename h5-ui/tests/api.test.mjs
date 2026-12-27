import { describe, expect, it, vi } from 'vitest';
import { createAppGraphHost } from '../src/graph/host.js';
import { createGraphApi } from '../../shared-ui/asset-graph/api.js';
import { mockTopology } from '../src/graph/mock-data.js';

const { Response, AbortController } = globalThis;
const asset = i => ({
  assetId: '00000000-0000-4000-8000-' + String(i).padStart(12, '0'),
  kind: i === 2 ? 'file' : 'creative', title: i === 2 ? '访谈提纲.pdf' : '访谈笔记',
  createdAt: '2026-12-01T09:00:00Z',
});
const a = asset(1), b = asset(2), c = asset(3);
const link = (source, target, displayPriority = 2) => ({ sourceId: source.assetId, targetId: target.assetId, displayPriority });
const page = {
  scope: 'overview', nodes: [a, b], edges: [link(a, b)], hasMore: false, nextCursor: null,
  nodesTruncated: false, edgesTruncated: false,
};
const success = overrides => Response.json({ success: true, data: { ...page, ...overrides } });
const expired = () => Response.json({ error: { code: 'AUTH_SESSION_EXPIRED' } }, { status: 401 });
const ticket = { jwt: 'MOCK_ACCESS_TOKEN' };
const renewed = { jwt: 'MOCK_RENEWED_TOKEN' };

function setup() {
  const callApp = vi.fn().mockResolvedValue(ticket);
  const fetch = vi.fn(async () => success());
  return { callApp, fetch, ...createGraphApi({ ...createAppGraphHost({ callApp }), fetch }) };
}

describe('图谱接口 · Web 宿主', () => {
  it('同源读取、续期和搜索只用宿主凭证，不依赖 App 通道', async () => {
    const getCredentials = vi.fn(reason => reason === 'expired' ? renewed : ticket);
    const fetch = vi.fn().mockResolvedValueOnce(expired()).mockResolvedValueOnce(success())
      .mockResolvedValueOnce(Response.json({ success: true, data: [a] }));
    const graph = createGraphApi({ getCredentials, fetch });
    expect((await graph.load()).nodes).toEqual(page.nodes);
    expect(await graph.search('a + b')).toEqual([a]);
    expect(getCredentials.mock.calls).toEqual([['initial'], ['expired']]);
    expect(fetch.mock.calls.map(([url, { headers }]) => [url, headers.clienttype, headers.Authorization])).toEqual([
      ['/api/v1/asset-graph', 'web', 'Bearer ' + ticket.jwt],
      ['/api/v1/asset-graph', 'web', 'Bearer ' + renewed.jwt],
      ['/api/v1/asset-graph?view=assets&q=a+%2B+b', 'web', 'Bearer ' + renewed.jwt],
    ]);
  });

  it('账号切换时不拿新凭证重放旧账号的请求', async () => {
    const token = node => ({ jwt: 'test.' + globalThis.btoa(JSON.stringify({ sub: node.assetId })) + '.test' });
    const renewal = Promise.withResolvers();
    const getCredentials = vi.fn().mockResolvedValueOnce(token(a)).mockReturnValueOnce(renewal.promise);
    const fetch = vi.fn().mockResolvedValueOnce(expired());
    const graph = createGraphApi({ getCredentials, fetch });
    const loading = graph.assets([a.assetId]);
    await vi.waitFor(() => expect(getCredentials).toHaveBeenCalledTimes(2));
    const searching = graph.search('访谈');
    renewal.resolve(token(b));
    await Promise.all([loading, searching].map(request => expect(request).rejects.toThrow('AUTH_REQUIRED')));
    expect(fetch).toHaveBeenCalledOnce();
  });
});

describe('图谱接口 · 凭证与请求', () => {
  it('仅平面视图补齐全量关系时省略 sphere，复用凭证且不改变后续球面请求', async () => {
    const { fullTopology, topology, fetch, callApp } = setup();
    const assets = [a, b].map((item, index) => ({ ...item, index }));
    const graph = { assets, neighbors: [[1], [0]] };
    fetch.mockResolvedValueOnce(mockTopology(graph)).mockResolvedValueOnce(mockTopology(graph));
    const full = await fullTopology();
    expect(full.ids).toEqual([a.assetId, b.assetId]);
    expect(Array.from(full.ends)).toEqual([0, 1]);
    await topology();
    expect(callApp).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls.map(([url, { headers }]) => [url, headers.Accept, headers.Authorization])).toEqual([
      ['/api/v1/asset-graph?view=topology', 'application/octet-stream', 'Bearer ' + ticket.jwt],
      ['/api/v1/asset-graph?view=topology', 'application/octet-stream; profile="sphere"', 'Bearer ' + ticket.jwt],
    ]);
  });

  it('补齐关系同样拒绝错误格式，并在取消时停止请求', async () => {
    const { fullTopology, fetch } = setup();
    await expect(fullTopology()).rejects.toThrow('INVALID_GRAPH');
    const controller = new AbortController();
    fetch.mockImplementationOnce(() => { controller.abort(); return success(); });
    await expect(fullTopology(controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetch.mock.calls[1][1].signal.aborted).toBe(true);
  });

  it('全景繁忙时有界退避并重新获取，首屏仍可独立请求', async () => {
    vi.useFakeTimers();
    try {
      const {topology,load,fetch}=setup();
      const busy=()=>Response.json({success:false,error:{code:'ASSET_GRAPH_BUSY'}},{status:503,headers:{'Retry-After':'1'}});
      const bytes=new Uint8Array(16);
      new DataView(bytes.buffer).setUint32(0,0x48414732);
      fetch.mockResolvedValueOnce(busy()).mockResolvedValueOnce(success()).mockResolvedValueOnce(busy())
        .mockResolvedValueOnce(new Response(bytes,{headers:{'Content-Type':'application/octet-stream'}}));
      const pending=topology();
      await vi.advanceTimersByTimeAsync(0);
      await expect(load()).resolves.toEqual(page);
      await vi.advanceTimersByTimeAsync(6500);
      await expect(pending).resolves.toMatchObject({ids:[]});
      expect(fetch.mock.calls.filter(([url])=>url.includes('view=topology'))).toHaveLength(3);
    } finally {vi.useRealTimers();}
  });

  it('离开图谱时取消尚在等待的全景重试', async () => {
    vi.useFakeTimers();
    try{
      const {topology,fetch}=setup();
      fetch.mockResolvedValueOnce(Response.json({success:false,error:{code:'ASSET_GRAPH_BUSY'}},{status:503}));
      const controller=new AbortController();
      const pending=topology(controller.signal);
      const outcome=expect(pending).rejects.toMatchObject({name:'AbortError'});
      await vi.advanceTimersByTimeAsync(0);
      controller.abort();
      await outcome;
      await vi.advanceTimersByTimeAsync(6000);
      expect(fetch).toHaveBeenCalledTimes(1);
    }finally{vi.useRealTimers();}
  });

  it('关联总数允许大于首屏，不接受小于已返回数量的值', async () => {
    const { load, fetch } = setup();
    fetch.mockResolvedValueOnce(success({scope:'focus',relatedAssetCount:32,edgesTruncated:true}));
    expect((await load({focusAssetId:a.assetId})).relatedAssetCount).toBe(32);
    fetch.mockResolvedValueOnce(success({scope:'focus',relatedAssetCount:0}));
    await expect(load({focusAssetId:a.assetId})).rejects.toThrow('INVALID_GRAPH');
  });

  it('首次并发只申请一次，凭证到达前不请求，之后复用并只带指定头和查询参数', async () => {
    const { load, callApp, fetch } = setup();
    let issue;
    callApp.mockReturnValueOnce(new Promise(resolve => { issue = resolve; }));
    const pending = [load(), load({ cursor: 'abc+/= %' })];
    expect(callApp.mock.calls).toEqual([[1]]);
    expect(fetch).not.toHaveBeenCalled();
    issue({ ...ticket, clientHeaders: { clientversion: '1.0', timezone: 'Asia/Shanghai', devicename: '%E4%B8%AD',
      clienttype: 'ignored', 'X-Ignore': 'ignored' } });
    await expect(Promise.all(pending)).resolves.toEqual([page, page]);
    fetch.mockResolvedValueOnce(success({ scope: 'focus' }));
    await load({ focusAssetId: a.assetId, cursor: 'x+y' });
    expect(callApp).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      '/api/v1/asset-graph', '/api/v1/asset-graph?cursor=abc%2B%2F%3D+%25',
      '/api/v1/asset-graph?focusAssetId=' + a.assetId + '&cursor=x%2By',
    ]);
    expect(fetch.mock.calls[0][1]).toEqual({
      method: 'GET', signal: expect.anything(), redirect: 'error', cache: 'no-store', credentials: 'omit',
      headers: { Accept: 'application/json; profile="sphere"', Authorization: 'Bearer ' + ticket.jwt, clienttype: 'app',
        devicename: '%E4%B8%AD', clientversion: '1.0', timezone: 'Asia/Shanghai' },
    });
  });

  it.each(['', null, 'Bearer invalid', 'a\nb', 1])('拦截不可用凭证 %j', async jwt => {
    const { load, callApp, fetch } = setup();
    callApp.mockResolvedValueOnce({ jwt });
    await expect(load()).rejects.toThrow('AUTH_REQUIRED');
    expect(fetch).not.toHaveBeenCalled();
    await expect(load()).resolves.toEqual(page);
  });

  it('仅 401 加过期错误触发一次共享更新，原请求参数不变', async () => {
    const { load, fetch, callApp } = setup();
    callApp.mockResolvedValueOnce(ticket).mockResolvedValueOnce(renewed);
    fetch.mockResolvedValueOnce(expired()).mockResolvedValueOnce(expired());
    await Promise.all([load({ cursor: 'x' }), load({ cursor: 'y' })]);
    expect(callApp.mock.calls).toEqual([[1], [1, { reason: 'expired' }]]);
    expect(fetch.mock.calls.map(([url]) => url.slice(-1))).toEqual(['x', 'y', 'x', 'y']);
    expect(fetch.mock.calls.map(([, opts]) => opts.headers.Authorization))
      .toEqual([ticket, ticket, renewed, renewed].map(item => 'Bearer ' + item.jwt));
  });

  it.each(['UNAUTHORIZED', 'AUTH_TOKEN_INVALID'])('打开图谱后按需取标题遇到 401 %s 时，复用一次 App 凭证更新', async code => {
    const { load, assets, fetch, callApp } = setup();
    await load();
    callApp.mockResolvedValueOnce(renewed);
    fetch.mockImplementation(async (url, options) => {
      if (options.headers.Authorization === 'Bearer ' + ticket.jwt) {
        return Response.json({ success: false, error: { code } }, { status: 401 });
      }
      const id = new URL(url, 'https://example.com').searchParams.get('ids');
      return Response.json({ success: true, data: [id === a.assetId ? a : b] });
    });
    await expect(Promise.all([assets([a.assetId]), assets([b.assetId])])).resolves.toEqual([[a], [b]]);
    expect(callApp.mock.calls).toEqual([[1], [1, { reason: 'expired' }]]);
    const requests = fetch.mock.calls.slice(1);
    expect(requests.map(([url]) => url)).toEqual([a, b, a, b].map(node =>
      '/api/v1/asset-graph?view=assets&ids=' + node.assetId));
    expect(requests.map(([, options]) => options.headers.Authorization))
      .toEqual([ticket, ticket, renewed, renewed].map(auth => 'Bearer ' + auth.jwt));
  });

  it('网关再次拒绝更新后的凭证时停止重试', async () => {
    const { assets, fetch, callApp } = setup();
    callApp.mockResolvedValueOnce(ticket).mockResolvedValueOnce(renewed);
    fetch.mockImplementation(async () => Response.json({ error: { code: 'UNAUTHORIZED' } }, { status: 401 }));
    await expect(assets([a.assetId])).rejects.toThrow('AUTH_REQUIRED');
    expect(callApp.mock.calls).toEqual([[1], [1, { reason: 'expired' }]]);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each(['same', 'failed', 'twice'])('刷新凭证无效或重试仍过期时停止，清除旧登录信息 %s', async mode => {
    const { load, fetch, callApp } = setup();
    callApp.mockResolvedValueOnce(ticket);
    if (mode === 'failed') callApp.mockRejectedValueOnce(new Error('AUTH_UNAVAILABLE'));
    if (mode === 'twice') callApp.mockResolvedValueOnce(renewed);
    fetch.mockImplementation(async () => expired());
    await expect(load()).rejects.toThrow('AUTH_REQUIRED');
    expect(fetch).toHaveBeenCalledTimes(mode === 'twice' ? 2 : 1);
    expect(callApp.mock.calls).toEqual([[1], [1, { reason: 'expired' }]]);
    fetch.mockResolvedValueOnce(success());
    await load();
    expect(callApp.mock.calls[2]).toEqual([1]);
  });

  it.each([
    [401, 'AUTH_SESSION_EXPIRED', 'Bearer error="invalid_token", reason="AUTH_SESSION_REPLACED"', 'AUTH_SESSION_REPLACED'],
    [401, 'AUTH_SESSION_REPLACED', '', 'AUTH_SESSION_REPLACED'],
    [401, null, 'Bearer reason="AUTH_SESSION_REPLACED"', 'AUTH_SESSION_REPLACED'],
    [401, null, '', 'AUTH_REQUIRED'],
    [403, 'AUTH_SESSION_EXPIRED', '', 'FORBIDDEN'],
    [404, null, '', 'INVALID_GRAPH'],
    [404, 'NOT_FOUND', '', 'INVALID_GRAPH'],
    [404, 'ASSET_GRAPH_DISABLED', '', 'ASSET_GRAPH_DISABLED'],
    [404, 'CONTENT_ASSET_NOT_FOUND', '', 'CONTENT_ASSET_NOT_FOUND'],
    [503, 'ASSET_GRAPH_DISABLED', '', 'ASSET_GRAPH_DISABLED'],
    [500, 'AUTH_SESSION_EXPIRED', '', 'INVALID_GRAPH'],
  ])('状态 %i 错误 %s 头 %s 不尝试刷新', async (status, code, header, expected) => {
    const { load, fetch, callApp } = setup();
    fetch.mockResolvedValueOnce(new Response(code ? JSON.stringify({ error: { code } }) : 'not JSON', {
      status, headers: { 'WWW-Authenticate': header },
    }));
    await expect(load()).rejects.toThrow(expected);
    expect(callApp.mock.calls).toEqual([[1]]);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([null, 'NOT_FOUND'])('焦点接口普通 404 %s 不误判为资产不可见', async code => {
    const { load, fetch } = setup();
    fetch.mockResolvedValueOnce(new Response(code ? JSON.stringify({ error: { code } }) : 'not JSON', {
      status: 404,
    }));
    await expect(load({ focusAssetId: a.assetId })).rejects.toThrow('INVALID_GRAPH');
  });

  it('关闭页面后过期登录回复不触发请求，切换视图取消进行中的请求', async () => {
    const { load, clear, callApp, fetch } = setup();
    let issue;
    callApp.mockReturnValueOnce(new Promise(resolve => { issue = resolve; }));
    const stale = load();
    clear();
    await expect(stale).rejects.toMatchObject({ name: 'AbortError' });
    await load();
    issue(renewed);
    const stop = new AbortController();
    fetch.mockImplementationOnce(() => { stop.abort(); return success(); });
    await expect(load({ signal: stop.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(callApp.mock.calls).toEqual([[1], [1]]);
    expect(fetch.mock.calls.map(([, opts]) => opts.headers.Authorization))
      .toEqual(['Bearer ' + ticket.jwt, 'Bearer ' + ticket.jwt]);
  });

  it('15 秒包含读响应的时间，即使请求没有回调也能解除等待', async () => {
    vi.useFakeTimers();
    try {
      const { load, fetch } = setup();
      fetch.mockReturnValueOnce(new Promise(() => {}));
      const check = expect(load()).rejects.toThrow('GRAPH_TIMEOUT');
      await vi.advanceTimersByTimeAsync(15000);
      await check;
      expect(fetch.mock.calls[0][1].signal.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('图谱接口 · 数据校验与分页', () => {
  it('接收空概览和孤立点，拒绝 256 KiB 以上的响应', async () => {
    const { load, fetch } = setup();
    fetch.mockResolvedValueOnce(success({ nodes: [], edges: [] }))
      .mockResolvedValueOnce(success({ edges: [] }))
      .mockResolvedValueOnce(success({ nodes: [a, { ...b, title: '大'.repeat(90000) }] }));
    expect((await load()).nodes).toEqual([]);
    expect((await load()).nodes).toEqual(page.nodes);
    await expect(load()).rejects.toThrow('INVALID_GRAPH');
  });

  it.each([
    { nodes: [a, a] }, { nodes: [a, { ...b, assetId: 'invalid' }] }, { nodes: [a, { ...b, kind: 'other' }] },
    { nodes: [a, { ...b, createdAt: 'not-a-date' }] }, { nodes: Array.from({ length: 101 }, (_, i) => asset(i)) },
    { edges: [link(a, c)] }, { edges: [link(a, a)] }, { edges: [link(b, a)] }, { edges: [link(a, b), link(a, b)] }, { edges: [link(a,b,0)] },
    { scope: 'focus' }, { nextCursor: 'bad' }, { hasMore: true, nextCursor: 'a'.repeat(513) }, { nodesTruncated: 1 },
  ])('忽略异常图谱响应 %#', async overrides => {
    const { load, fetch } = setup();
    fetch.mockResolvedValueOnce(success(overrides));
    await expect(load()).rejects.toThrow('INVALID_GRAPH');
  });

  it('直接关联只允许中心与邻居之间的连线，中心失效时单独提示', async () => {
    const { load, fetch } = setup();
    fetch.mockResolvedValueOnce(success({ scope: 'focus', nodes: [a, b, c] }))
      .mockResolvedValueOnce(success({ scope: 'focus' }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: 'CONTENT_ASSET_NOT_FOUND' } }), { status: 404 }));
    await expect(load({ focusAssetId: c.assetId })).rejects.toThrow('INVALID_GRAPH');
    await expect(load({ focusAssetId: c.assetId })).rejects.toThrow('INVALID_GRAPH');
    await expect(load({ focusAssetId: c.assetId })).rejects.toThrow('CONTENT_ASSET_NOT_FOUND');
  });


});
