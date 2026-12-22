import { expect, it, vi } from 'vitest';
import type { AppConfig } from '../../src/config/config.js';
import type { AssetPage, LiveAssetPage } from '../../src/modules/content-assets/content-asset-list.js';
import { AssetPageCache } from '../../src/modules/content-assets/home-page-cache.js';

const config = {queuePrefix:'fixture',telemetry:{version:'v1'}} as AppConfig;
const empty: AssetPage & LiveAssetPage = {items:[], nextCursor:null};

it('coalesces in-flight fills by query and version and retries a failed fill', async () => {
  const redis = {get:vi.fn(),set:vi.fn()}, cache = new AssetPageCache(config,redis);
  const address = cache.address('owner');
  let finish!: (result: {base: AssetPage; live: LiveAssetPage}) => void;
  const pending = new Promise<{base: AssetPage; live: LiveAssetPage}>(resolve => {finish=resolve;});
  const load = vi.fn().mockRejectedValueOnce(new Error('unavailable')).mockReturnValueOnce(pending);
  await expect(cache.fill(address,'1',load)).rejects.toThrow('unavailable');
  const first = cache.fill(address,'1',load), second = cache.fill(address,'1',load);
  finish({base:empty,live:empty});
  expect(await Promise.all([first,second])).toEqual([empty,empty]);
  expect(load).toHaveBeenCalledTimes(2);
  const [key, value, mode, ttl] = redis.set.mock.calls[0]!;
  expect([key, mode, ttl]).toEqual([address.key,'EX',86400]);
  redis.get.mockResolvedValue(value);
  expect(await cache.candidate(address)).toMatchObject({version:'1',page:empty});
  expect(await cache.candidate({...address,query:'other-query-in-same-slot'})).toBeUndefined();
});

it('deduplicates complete type/source pairs and isolates pagination, sorting inputs and accounts', () => {
  const cache = new AssetPageCache(config,{get:vi.fn(),set:vi.fn()});
  const pairs = cache.address('a',undefined,['image','file','image'],undefined,['home','chat','home']);
  expect(cache.address('a',undefined,['file','image'],undefined,['chat','home'])).toEqual(pairs);
  expect(cache.address('a',undefined,['file','image'],undefined,['home','chat']).query).not.toBe(pairs.query);
  expect(() => cache.address('a',undefined,['file','image'],undefined,['chat'])).toThrow();
  expect(cache.address('a','cursor').query).not.toBe(cache.address('a').query);
  expect(cache.address('b').key).not.toBe(cache.address('a').key);
  expect(new Set(Array.from({length:300},(_,i)=>cache.address('a','cursor-'+i).key)).size).toBeLessThanOrEqual(31);
});
