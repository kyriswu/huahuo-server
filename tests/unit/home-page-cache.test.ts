import type pg from 'pg';
import { expect, it, vi } from 'vitest';
import { HomePageCache } from '../../src/modules/content-assets/home-page-cache.js';

it('coalesces a slow fill, retries failures and expires the original snapshot', async () => {
  const pool = { query: async () => ({ rows: [{ version: '1' }] }) } as unknown as pg.Pool;
  const scope = { userId: 'owner', sessionId: 'session', traceId: 'trace' };
  const cache = new HomePageCache<string>();
  let finish!: (page: string) => void;
  const pending = new Promise<string>(resolve => { finish = resolve; });
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
  const load = vi.fn<() => Promise<string>>()
    .mockRejectedValueOnce(new Error('unavailable')).mockReturnValueOnce(pending).mockResolvedValue('new');
  try {
    await expect(cache.read(pool, scope, load)).rejects.toThrow('unavailable');
    const first = cache.read(pool, scope, load);
    await Promise.resolve();
    clock.mockReturnValue(4000);
    const second = cache.read(pool, scope, load);
    await Promise.resolve();
    expect(load).toHaveBeenCalledTimes(2);
    finish('old');
    expect(await Promise.all([first, second])).toEqual(['old', 'old']);
    expect(await cache.read(pool, scope, load)).toBe('new');
    expect(await cache.read(pool, scope, load)).toBe('new');
    expect(load).toHaveBeenCalledTimes(3);
  } finally { clock.mockRestore(); }
});
