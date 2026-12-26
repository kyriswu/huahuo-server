import { afterEach, expect, it, vi } from 'vitest';
import { digest } from '../../src/lib/crypto.js';
import { ManticoreWorldStore, worldTables } from '../../src/integrations/search-index/world.js';

const store = new ManticoreWorldStore({url:'http://localhost:9308', token:'a'.repeat(64)});
const source = {
  article_id: 17, part: 'subtitle', ordinal: 0, start_utf16: 0,
  end_utf16: 6, raw_text: '甲😀 X7', block_hash: digest('甲😀 X7'),
};
const row = { id: 501, ...source };
const hit = { _id: row.id, _source: source };
const search = { timed_out: false, hits: { total_relation: 'eq', total: 1, hits: [hit] } };
const bulk = { table: worldTables.blocks, created: 1, status: 201 };
const result = { skipped_lines: 0, errors: false, items: [{bulk}] };

afterEach(() => vi.unstubAllGlobals());

it('only inserts new source rows in single-table batches and propagates cancellation', async () => {
  const calls: number[] = [];
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer ' + 'a'.repeat(64));
    const lines = String(init.body).trimEnd().split('\n').map(line => JSON.parse(line));
    calls.push(lines.length);
    expect(lines[0]).toEqual({ insert: { table: worldTables.blocks, id: calls.length === 1 ? 501 : 565, doc: source } });
    return Response.json({ ...result, items: [{ bulk: { ...bulk, created: lines.length } }] });
  }));
  await store.insertBlocks(Array.from({length:65}, (_, i) => ({ ...row, id: 501 + i })));
  await expect(store.insertBlocks([row], AbortSignal.abort())).rejects.toMatchObject({name:'AbortError'});
  expect(calls).toEqual([64, 1]);
});

it.each([
  { ...result, errors: true },
  { ...result, skipped_lines: 1 },
  { ...result, items: [{bulk: {...bulk, table: worldTables.chunks}}] },
  { ...result, items: [{bulk: {...bulk, created: 0}}] },
  { ...result, items: [{bulk: {...bulk, error:'conflict'}}] },
  { ...result, items: [{bulk}, {bulk}] },
])('rejects partial or mismatched bulk acknowledgements (%#)', async bad => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(bad)));
  await expect(store.insertBlocks([row])).rejects.toThrow('WORLD_STORE_RESPONSE_INVALID');
});

it('returns ordered, distinct hits and leaves genuinely absent rows for recovery', async () => {
  const sender = vi.fn(async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    expect(body).toMatchObject({ table: worldTables.blocks, limit: 4, options: { max_matches: 4, cutoff: 0 },
      query: { in: { id: [501, 502, 503] } } });
    return Response.json({ ...search, hits: { ...search.hits, total: 2, hits: [{ ...hit, _id: 503 }, hit] } });
  });
  vi.stubGlobal('fetch', sender);
  expect(await store.readBlocks([])).toEqual([]);
  expect(await store.readBlocks([501, 502, 501, 503])).toEqual([row, { ...row, id:503 }]);
  expect(sender).toHaveBeenCalledTimes(1);
});

it.each([
  { ...search, timed_out: true },
  { ...search, warning: {reason: 'partial'} },
  { ...search, hits: { ...search.hits, total_relation: 'gte' } },
  { ...search, hits: { ...search.hits, total: 2 } },
  { ...search, hits: { ...search.hits, total: 2, hits: [hit, hit] } },
  { ...search, hits: { ...search.hits, hits: [{ ...hit, _id: 503 }] } },
  { ...search, hits: { ...search.hits, hits: [{ ...hit, _source: { ...source, raw_text: '乙😀 X7' } }] } },
])('refuses truncated responses, unrequested IDs and corrupt data (%#)', async bad => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(bad)));
  await expect(store.readBlocks([501, 502])).rejects.toThrow('WORLD_STORE_RESPONSE_INVALID');
});

it('retries only smaller read pages when the transport rejects an oversized response', async () => {
  const sender = vi.fn().mockResolvedValueOnce(new Response('x'.repeat(4 * 1024 * 1024 + 1)))
    .mockResolvedValueOnce(Response.json(search))
    .mockResolvedValueOnce(Response.json({ ...search, hits: { ...search.hits, total:0, hits:[] } }));
  vi.stubGlobal('fetch', sender);
  expect(await store.readBlocks([501, 502])).toEqual([row]);
  expect(sender.mock.calls.map(([,init]) => JSON.parse(init.body).query.in.id)).toEqual([[501, 502], [501], [502]]);
});

it('rejects invalid IDs, duplicate writes and changes to source text before transport', async () => {
  const sender = vi.fn();
  vi.stubGlobal('fetch', sender);
  await expect(store.insertWithdrawal(2 ** 52, 1)).rejects.toThrow('WORLD_STORE_INPUT_INVALID');
  await expect(store.insertBlocks([row, row])).rejects.toThrow('WORLD_STORE_INPUT_INVALID');
  await expect(store.insertBlocks([{ ...row, end_utf16:5 }])).rejects.toThrow('WORLD_STORE_INPUT_INVALID');
  await expect(store.readArticles([Number.MAX_SAFE_INTEGER + 1])).rejects.toThrow('WORLD_STORE_INPUT_INVALID');
  await expect(store.removeBuild(17, 0)).rejects.toThrow('WORLD_STORE_INPUT_INVALID');
  expect(sender).not.toHaveBeenCalled();
});
