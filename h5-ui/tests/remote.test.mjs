import { expect, it, vi } from 'vitest';
import { createAssetGraphView } from '../../shared-ui/asset-graph/view.js';
import { mountRemoteAssetGraph } from '../../shared-ui/asset-graph/remote.js';

vi.mock('../../shared-ui/asset-graph/view.js', () => ({ createAssetGraphView: vi.fn() }));

function fakeView() {
  return {
    ready: Promise.resolve(true), busy: vi.fn(), present: vi.fn(), error: vi.fn(),
    destroy: vi.fn(), snapshot: vi.fn(),
  };
}

it('同页两个图谱独立加载，销毁一个实例会中止它的请求，保留另一个实例', async () => {
  const first = fakeView(), second = fakeView();
  createAssetGraphView.mockReturnValueOnce(first).mockReturnValueOnce(second);
  const started = Promise.withResolvers(), pending = Promise.withResolvers();
  const a = mountRemoteAssetGraph({}, {
    getCredentials: () => ({ jwt: 'fixture-a' }),
    fetch: (_, options) => {
      started.resolve(options);
      return pending.promise;
    },
  });
  const response = () => globalThis.Response.json({
    success: true,
    data: { scope: 'overview', nodes: [], edges: [], hasMore: false, nextCursor: null,
      nodesTruncated: false, edgesTruncated: false },
  });
  const fetch = vi.fn(response);
  const b = mountRemoteAssetGraph({}, { getCredentials: () => ({ jwt: 'fixture-b' }), fetch });
  const { signal, headers } = await started.promise;
  expect(headers.Authorization).toBe('Bearer fixture-a');
  a.destroy();
  a.destroy();
  expect(signal.aborted).toBe(true);
  pending.resolve(response());
  await a.refresh();
  expect(await a.ready).toBe(false);
  expect(first.destroy).toHaveBeenCalledOnce();
  expect(first.present).not.toHaveBeenCalled();
  expect(first.error).not.toHaveBeenCalled();

  expect(await b.ready).toBe(true);
  expect(fetch.mock.calls[0][1].headers.Authorization).toBe('Bearer fixture-b');
  expect(createAssetGraphView.mock.calls[1][1].onAssetOpen).toBeUndefined();
  expect(second.present).toHaveBeenCalledOnce();
  await b.refresh();
  expect(second.present).toHaveBeenCalledTimes(2);
  b.destroy();
});
