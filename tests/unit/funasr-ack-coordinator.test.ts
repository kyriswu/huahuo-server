import type pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { FunAsrAckCoordinator } from '../../src/modules/funasr/ack-coordinator.js';
import type { FunAsrNodePoolState, FunAsrNodePoolStore } from '../../src/modules/funasr/node-pool-store.js';
import type { AckNodePoolSize, AckNodePoolSnapshot } from '../../src/integrations/funasr-compute/ack-node-pool.js';

function fixture() {
  let now = 60_000;
  let locked = false;
  let state: FunAsrNodePoolState = {
    idleSince: null, startedAt: null, readyAt: null, maxConcurrency: null, startupTimedOut: false,
    desiredOperation: null, operationAt: null, operationAccepted: false,
  };
  const tasks = { queued: 0, active: 0 };
  const snapshot: AckNodePoolSnapshot = { state: 'active', desiredSize: 0, totalNodes: 0 };
  const pool = {
    describe: vi.fn(async () => ({ ...snapshot })),
    setDesiredSize: vi.fn(async (size: AckNodePoolSize) => {
      snapshot.desiredSize = size;
      snapshot.state = 'scaling';
    }),
  };
  const store: Pick<FunAsrNodePoolStore, 'withLock' | 'counts'> = {
    async counts() { return { ...tasks }; },
    async withLock(operation) {
      if (locked) return false;
      locked = true;
      try { await operation({ ...state }, async next => { state = next; }, {} as pg.PoolClient); }
      finally { locked = false; }
      return true;
    },
  };
  const ready = vi.fn<() => Promise<number | null>>(async () => null);
  const logger = { info: vi.fn(), warn: vi.fn() };
  const coordinator = () => new FunAsrAckCoordinator(store, pool, ready, { idleMs: 300_000, startupTimeoutMs: 1000 }, logger, () => now);
  return {
    tasks, snapshot, pool, ready, logger, coordinator,
    state: () => state,
    advance(ms: number) { now += ms; },
    finishResize() { snapshot.totalNodes = snapshot.desiredSize; snapshot.state = 'active'; },
  };
}

describe('FunASR ACK node pool coordination', () => {
  it('starts for the first durable tasks and concurrent workers request one resize', async () => {
    const f = fixture();
    f.tasks.queued = 2;
    await Promise.all([f.coordinator().collect(), f.coordinator().collect()]);
    expect(f.pool.setDesiredSize.mock.calls).toEqual([[1, undefined]]);
    expect(f.state().desiredOperation).toBe(1);
    expect(f.state().readyAt).toBeNull();

    f.finishResize();
    await f.coordinator().collect();
    expect(f.state().readyAt).toBeNull();
    f.ready.mockResolvedValue(4);
    await f.coordinator().collect();
    expect(f.state().readyAt).toBeInstanceOf(Date);
    expect(f.state().maxConcurrency).toBe(4);
    expect(f.pool.setDesiredSize).toHaveBeenCalledTimes(1);
  });

  it('persists capacity changes and clears admission when the CPU Pod stops reporting capacity', async () => {
    const f = fixture();
    f.snapshot.totalNodes = f.snapshot.desiredSize = 1;
    f.ready.mockResolvedValue(8);
    await f.coordinator().collect();
    const readyAt = f.state().readyAt;
    expect(f.state().maxConcurrency).toBe(8);

    f.advance(1000);
    f.ready.mockResolvedValue(2);
    await f.coordinator().collect();
    expect(f.state()).toMatchObject({ readyAt, maxConcurrency: 2 });

    f.ready.mockResolvedValue(null);
    await f.coordinator().collect();
    expect(f.state()).toMatchObject({ readyAt: null, maxConcurrency: null });
  });

  it('does not reopen admission if Describe remains stale after ACK accepted a downscale', async () => {
    const f = fixture();
    f.snapshot.totalNodes = f.snapshot.desiredSize = 1;
    f.ready.mockResolvedValue(1);
    await f.coordinator().collect();
    f.advance(300_000);
    f.pool.setDesiredSize.mockResolvedValueOnce(undefined);
    await f.coordinator().collect();
    f.tasks.queued = 1;
    f.advance(30_000);
    await f.coordinator().collect();
    expect(f.state()).toMatchObject({ readyAt: null, maxConcurrency: null, desiredOperation: 0, operationAccepted: true });
    expect(f.pool.setDesiredSize).toHaveBeenCalledTimes(1);
    expect(f.logger.warn).toHaveBeenCalledWith(expect.objectContaining({ code: 'FUNASR_ACK_SHUTDOWN_TIMEOUT' }), expect.any(String));
  });

  it('holds the pool through pending delivery and resumes the same idle timer after restart', async () => {
    const f = fixture();
    f.snapshot.totalNodes = f.snapshot.desiredSize = 1;
    f.ready.mockResolvedValue(1);
    f.tasks.active = 1;
    await f.coordinator().collect();
    f.advance(600_000);
    await f.coordinator().collect();
    expect(f.state().idleSince).toBeNull();
    expect(f.pool.setDesiredSize).not.toHaveBeenCalled();

    f.tasks.active = 0;
    await f.coordinator().collect();
    const idleSince = f.state().idleSince;
    f.advance(299_999);
    await f.coordinator().collect();
    expect(f.state().idleSince).toEqual(idleSince);
    expect(f.pool.setDesiredSize).not.toHaveBeenCalled();
    f.advance(1);
    await f.coordinator().collect();
    expect(f.pool.setDesiredSize.mock.calls).toEqual([[0, undefined]]);
    f.finishResize();
    await f.coordinator().collect();
    expect(f.logger.info).toHaveBeenCalledWith(expect.objectContaining({ event: 'funasr.ack.stopped', runtimeMs: 900_000 }), expect.any(String));
  });

  it('cancels idle on new work and checks for arrivals again before resize', async () => {
    const f = fixture();
    f.snapshot.totalNodes = f.snapshot.desiredSize = 1;
    f.ready.mockResolvedValue(1);
    await f.coordinator().collect();
    f.advance(300_000);
    f.pool.describe.mockImplementationOnce(async () => {
      f.tasks.queued = 1;
      return { ...f.snapshot };
    });
    await f.coordinator().collect();
    expect(f.state().idleSince).toBeNull();
    expect(f.pool.setDesiredSize).not.toHaveBeenCalled();
  });

  it('waits for an issued downscale to settle before requesting new capacity', async () => {
    const f = fixture();
    f.snapshot.totalNodes = f.snapshot.desiredSize = 1;
    f.ready.mockResolvedValue(1);
    await f.coordinator().collect();
    f.advance(300_000);
    await f.coordinator().collect();
    f.tasks.queued = 1;
    await f.coordinator().collect();
    expect(f.pool.setDesiredSize.mock.calls).toEqual([[0, undefined]]);
    expect(f.state().readyAt).toBeNull();
    f.finishResize();
    await f.coordinator().collect();
    expect(f.pool.setDesiredSize.mock.calls).toEqual([[0, undefined], [1, undefined]]);
  });

  it('reconciles an accepted write with a lost response and logs a startup timeout once', async () => {
    const f = fixture();
    f.tasks.queued = 1;
    f.pool.setDesiredSize.mockImplementationOnce(async size => {
      f.snapshot.desiredSize = size;
      f.snapshot.state = 'scaling';
      throw new Error('lost response');
    });
    await f.coordinator().collect();
    f.advance(2000);
    await f.coordinator().collect();
    await f.coordinator().collect();
    expect(f.pool.setDesiredSize).toHaveBeenCalledTimes(1);
    expect(f.logger.warn.mock.calls.filter(([fields]) => fields.code === 'FUNASR_ACK_STARTUP_TIMEOUT')).toHaveLength(1);
    f.finishResize();
    f.ready.mockResolvedValue(1);
    await f.coordinator().collect();
    expect(f.state().readyAt).toBeInstanceOf(Date);
  });

  it('retries a rejected scale-up without reporting node runtime for the failed attempt', async () => {
    const f = fixture();
    f.tasks.queued = 1;
    f.pool.setDesiredSize.mockRejectedValueOnce(new Error('request failed before resize'));
    await f.coordinator().collect();
    f.advance(15_000);
    await f.coordinator().collect();
    expect(f.pool.setDesiredSize.mock.calls).toEqual([[1, undefined], [1, undefined]]);
    expect(f.logger.info.mock.calls.some(([fields]) => fields.event === 'funasr.ack.stopped')).toBe(false);
  });
});
