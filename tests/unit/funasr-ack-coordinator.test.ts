import type pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { AckNodePoolCoordinator, type AckPoolWorkload } from '../../src/modules/processing-nodes/ack-pool-coordinator.js';
import { ackComputeStatus, type AckComputeObservation } from '../../src/modules/processing-nodes/compute-status.js';
import type { FunAsrNodePoolState } from '../../src/modules/funasr/node-pool-store.js';
import type { AckNodePoolSize, AckNodePoolSnapshot } from '../../src/integrations/funasr-compute/ack-node-pool.js';

function fixture(startupTimeoutMs = 1000) {
  let now = 60_000;
  let locked = false;
  let state: FunAsrNodePoolState = {
    idleSince: null, startedAt: null, readyAt: null, maxConcurrency: null, startupTimedOut: false,
    desiredOperation: null, operationAt: null, operationAccepted: false,
  };
  let documentReadiness: Pick<FunAsrNodePoolState, 'readyAt' | 'maxConcurrency' | 'startupTimedOut'> = {
    readyAt: null, maxConcurrency: null, startupTimedOut: false,
  };
  const tasks = { queued: 0, active: 0 };
  const documentTasks = { queued: 0, active: 0 };
  const snapshot: AckNodePoolSnapshot = { state: 'active', desiredSize: 0, totalNodes: 0, name: 'nodepool-cpu' };
  const pool = {
    describe: vi.fn(async () => ({ ...snapshot })),
    setDesiredSize: vi.fn(async (size: AckNodePoolSize) => {
      snapshot.desiredSize = size;
      snapshot.state = 'scaling';
    }),
  };
  const store: AckPoolWorkload['store'] = {
    async read() { return { ...state }; },
    async counts() { return { ...tasks }; },
    async withLock(operation) {
      if (locked) return false;
      locked = true;
      try {
        await operation({ ...state }, async (next, peer) => {
          state = next;
          if (peer) documentReadiness = peer;
        }, {} as pg.PoolClient);
      }
      finally { locked = false; }
      return true;
    },
  };
  const ready = vi.fn<() => Promise<number | null>>(async () => null);
  const logger = { info: vi.fn(), warn: vi.fn() };
  const report = vi.fn<(observation: AckComputeObservation) => Promise<void>>(async () => {});
  const documentReady = vi.fn<() => Promise<number | null>>(async () => null);
  const documentReport = vi.fn<(observation: AckComputeObservation) => Promise<void>>(async () => {});
  const asr: AckPoolWorkload = { name: 'funasr', store, readCapacity: ready, startupTimeoutMs, report };
  const document: AckPoolWorkload = {
    name: 'document', readCapacity: documentReady, startupTimeoutMs: startupTimeoutMs * 2, report: documentReport,
    store: { ...store, read: async () => ({ ...state, ...documentReadiness }), counts: async () => ({ ...documentTasks }) },
  };
  const coordinator = (shared = false, options: Partial<ConstructorParameters<typeof AckNodePoolCoordinator>[2]> = {}) =>
    new AckNodePoolCoordinator(pool, shared ? [asr, document] : [asr], { idleMs: 300_000, ...options }, logger, () => now);
  return {
    tasks, documentTasks, snapshot, pool, ready, documentReady, logger, coordinator, report, documentReport,
    state: () => state, documentState: () => ({ ...state, ...documentReadiness }),
    advance(ms: number) { now += ms; },
    finishResize() { snapshot.totalNodes = snapshot.desiredSize; snapshot.state = 'active'; },
  };
}

describe('FunASR ACK node pool coordination', () => {
  it('rechecks useful demand after an elastic start fails and respects the cooldown', async () => {
    const f = fixture();
    const shouldStart = vi.fn(async () => true);
    const coordinator = f.coordinator(false, { shouldStart, startRetryMs: 180_000 });
    f.pool.setDesiredSize.mockRejectedValueOnce(new Error('no capacity'));
    await coordinator.collect();
    expect(f.pool.setDesiredSize).toHaveBeenCalledTimes(1);
    f.advance(179_000);
    await coordinator.collect();
    expect(f.pool.setDesiredSize).toHaveBeenCalledTimes(1);
    shouldStart.mockResolvedValue(false);
    f.advance(1000);
    await coordinator.collect();
    expect(f.pool.setDesiredSize).toHaveBeenCalledTimes(1);
    expect(f.state().desiredOperation).toBeNull();
  });

  it('retracts an unallocated elastic request after startup expires and demand is gone', async () => {
    const f = fixture(60_000);
    const shouldStart = vi.fn(async () => true);
    const coordinator = f.coordinator(false, { shouldStart, startRetryMs: 180_000 });
    await coordinator.collect();
    f.snapshot.state = 'active';

    f.advance(60_000);
    await coordinator.collect();
    expect(f.pool.setDesiredSize.mock.calls).toEqual([[1, undefined]]);

    shouldStart.mockResolvedValue(false);
    f.snapshot.state = 'scaling';
    await coordinator.collect();
    expect(f.pool.setDesiredSize).toHaveBeenCalledTimes(1);

    f.snapshot.state = 'active';
    await Promise.all([coordinator.collect(), f.coordinator(false, { shouldStart }).collect()]);
    expect(f.pool.setDesiredSize.mock.calls).toEqual([[1, undefined], [0, undefined]]);
    f.finishResize();
    await coordinator.collect();
    expect(f.state()).toMatchObject({ startedAt: null, desiredOperation: null, readyAt: null });
  });

  it('waits for fresh observations before retrying a lost cancellation of an unallocated target', async () => {
    const f = fixture(60_000);
    const coordinator = f.coordinator();
    f.snapshot.desiredSize = 1;
    await coordinator.collect();
    f.advance(60_000);
    f.pool.setDesiredSize.mockResolvedValueOnce(undefined);
    await coordinator.collect();
    expect(f.pool.setDesiredSize.mock.calls).toEqual([[0, undefined]]);

    f.advance(60_000);
    await coordinator.collect();
    f.advance(14_999);
    await coordinator.collect();
    expect(f.pool.setDesiredSize).toHaveBeenCalledTimes(1);
    f.advance(1);
    await coordinator.collect();
    expect(f.pool.setDesiredSize.mock.calls).toEqual([[0, undefined], [0, undefined]]);
  });

  it('reports standby, unconfirmed requests and readiness from the reconciled pool and task counts', async () => {
    const f = fixture(60_000);
    const coordinator = f.coordinator();
    const target = { kind: 'ack-node-pool', device: 'cpu', regionId: 'cn-beijing', clusterId: 'cfixture', nodePoolId: 'npfixture' } as const;
    const status = () => ackComputeStatus(target, f.report.mock.lastCall![0], { idleMs: 300_000, startupTimeoutMs: 1000, submissionConcurrency: 2 });
    await coordinator.collect();
    expect(status()).toMatchObject({ target: { ...target, name: 'nodepool-cpu' }, state: 'standby', nodes: { actual: 0, desired: 0 }, queued: 0, active: 0, submissionSlots: null });

    f.snapshot.state = 'updating';
    await coordinator.collect();
    expect(status().state).toBe('waiting_for_capacity');
    f.snapshot.state = 'active';

    f.tasks.queued = 3;
    f.pool.setDesiredSize.mockRejectedValueOnce(new Error('resize receipt lost'));
    await coordinator.collect();
    expect(status()).toMatchObject({ state: 'request_unconfirmed', nodes: { actual: 0, desired: 0 }, queued: 3 });

    f.advance(20_000);
    await coordinator.collect();
    expect(status().state).toBe('provisioning');
    f.finishResize();
    await coordinator.collect();
    expect(status()).toMatchObject({ state: 'warming_up', nodes: { actual: 1, desired: 1 }, submissionSlots: null });

    f.ready.mockResolvedValue(4);
    f.tasks.active = 2;
    await coordinator.collect();
    expect(status()).toMatchObject({ state: 'working', active: 2, submissionSlots: 2 });

    f.pool.describe.mockRejectedValueOnce(new Error('provider unavailable'));
    await coordinator.collect();
    expect(status()).toMatchObject({ state: 'observation_unavailable', nodes: null, active: 2, submissionSlots: null });
  });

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
    f.advance(10_000);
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

describe('shared FunASR and Docling ACK node pool', () => {
  it('recovers a timed-out accepted downscale at the old size with fresh document demand after restart', async () => {
    const f = fixture(20_000);
    f.snapshot.desiredSize = f.snapshot.totalNodes = 1;
    f.documentReady.mockResolvedValue(6);
    await f.coordinator(true).collect();
    f.advance(300_000);
    f.pool.setDesiredSize.mockResolvedValueOnce(undefined);
    await f.coordinator(true).collect();
    f.documentTasks.queued = 1;
    f.advance(39_999);
    await f.coordinator(true).collect();
    expect(f.state()).toMatchObject({ desiredOperation: 0, operationAccepted: true });
    expect(f.documentState().readyAt).toBeNull();

    f.advance(1);
    await f.coordinator(true).collect();
    expect(f.state()).toMatchObject({ desiredOperation: 0, operationAccepted: false });
    expect(f.logger.warn).toHaveBeenCalledWith(expect.objectContaining({
      code: 'ACK_RESIZE_NOT_CONVERGED', desiredSize: 0, observedSize: 1, elapsedMs: 40_000,
    }), expect.any(String));
    f.advance(14_999);
    await f.coordinator(true).collect();
    expect(f.documentState().readyAt).toBeNull();
    f.advance(1);
    await f.coordinator(true).collect();
    expect(f.documentState()).toMatchObject({ desiredOperation: null, idleSince: null, maxConcurrency: 6 });
    expect(f.state().maxConcurrency).toBeNull();
    expect(f.pool.setDesiredSize.mock.calls).toEqual([[0, undefined]]);
  });

  it('retries an accepted scale-up only on repeated settled observations with outstanding work', async () => {
    const f = fixture();
    f.tasks.queued = 1;
    f.pool.setDesiredSize.mockResolvedValueOnce(undefined);
    await f.coordinator(true).collect();
    f.snapshot.state = 'scaling';
    f.advance(60_000);
    await f.coordinator(true).collect();
    expect(f.state().operationAccepted).toBe(true);
    f.snapshot.state = 'active';
    await f.coordinator(true).collect();
    f.advance(14_999);
    await f.coordinator(true).collect();
    expect(f.pool.setDesiredSize.mock.calls).toEqual([[1, undefined]]);
    f.advance(1);
    await f.coordinator(true).collect();
    await f.coordinator(true).collect();
    expect(f.pool.setDesiredSize.mock.calls).toEqual([[1, undefined], [1, undefined]]);
  });

  it('starts the shared pool for a document with no audio demand', async () => {
    const f = fixture();
    f.documentTasks.queued = 1;
    await f.coordinator(true).collect();
    expect(f.pool.setDesiredSize.mock.calls).toEqual([[1, undefined]]);
    f.finishResize();
    f.documentReady.mockResolvedValue(6);
    await f.coordinator(true).collect();
    expect(f.state().readyAt).toBeNull();
    expect(f.documentState().maxConcurrency).toBe(6);
  });

  it('serializes two workers when both workloads arrive together', async () => {
    const f = fixture();
    f.documentTasks.queued = 1;
    const first = f.coordinator(true);
    const second = f.coordinator(true);
    f.pool.describe.mockImplementationOnce(async () => {
      f.tasks.queued = 2;
      await second.collect();
      return { ...f.snapshot };
    });
    await first.collect();
    expect(f.pool.setDesiredSize.mock.calls).toEqual([[1, undefined]]);
    expect(f.report.mock.lastCall![0].counts).toEqual({ queued: 2, active: 0 });
    expect(f.documentReport.mock.lastCall![0].counts).toEqual({ queued: 1, active: 0 });
  });

  it('persists and reports independent readiness budgets and capacity, even when one readiness endpoint fails', async () => {
    const f = fixture();
    f.snapshot.desiredSize = f.snapshot.totalNodes = 1;
    f.documentTasks.queued = 1;
    f.ready.mockResolvedValue(2);
    f.documentReady.mockRejectedValue(new Error('document model is warming up'));
    await f.coordinator(true).collect();
    f.advance(1500);
    await f.coordinator(true).collect();
    expect(f.state()).toMatchObject({ maxConcurrency: 2, startupTimedOut: false, idleSince: null });
    expect(f.documentState()).toMatchObject({ readyAt: null, maxConcurrency: null, startupTimedOut: false });
    f.advance(500);
    await f.coordinator(true).collect();
    expect(f.documentState().startupTimedOut).toBe(true);
    expect(f.state().startupTimedOut).toBe(false);

    f.ready.mockResolvedValue(4);
    f.documentReady.mockResolvedValue(6);
    await f.coordinator(true).collect();
    expect(f.report.mock.lastCall![0].coordination.maxConcurrency).toBe(4);
    expect(f.documentReport.mock.lastCall![0].coordination.maxConcurrency).toBe(6);
    f.ready.mockResolvedValue(null);
    await f.coordinator(true).collect();
    expect(f.state().readyAt).toBeNull();
    expect(f.documentState().maxConcurrency).toBe(6);
    expect(f.pool.setDesiredSize).not.toHaveBeenCalled();
  });

  it('restarts the idle window after either workload runs, waits for both deliveries and persists the window across workers', async () => {
    const f = fixture();
    f.snapshot.desiredSize = f.snapshot.totalNodes = 1;
    f.ready.mockResolvedValue(2);
    f.documentReady.mockResolvedValue(6);
    await f.coordinator(true).collect();
    f.advance(300_000);
    // This document assignment appears after the first demand read at the expiry boundary.
    f.documentReady.mockImplementationOnce(async () => {
      f.documentTasks.queued = 1;
      return 6;
    });
    await f.coordinator(true).collect();
    expect(f.state().idleSince).toBeNull();
    f.documentTasks.queued = 0;
    f.documentTasks.active = 1;
    f.tasks.active = 1;
    await f.coordinator(true).collect();
    f.advance(300_000);
    f.tasks.active = 0;
    await f.coordinator(true).collect();
    expect(f.pool.setDesiredSize).not.toHaveBeenCalled();
    f.documentTasks.active = 0;
    await f.coordinator(true).collect();
    f.advance(299_999);
    await f.coordinator(true).collect();
    expect(f.pool.setDesiredSize).not.toHaveBeenCalled();
    f.advance(1);
    await f.coordinator(true).collect();
    expect(f.pool.setDesiredSize.mock.calls).toEqual([[0, undefined]]);
    expect(f.state().readyAt).toBeNull();
    expect(f.documentState().readyAt).toBeNull();

    f.documentTasks.queued = 1;
    await f.coordinator(true).collect();
    expect(f.pool.setDesiredSize).toHaveBeenCalledTimes(1);
    f.finishResize();
    await f.coordinator(true).collect();
    expect(f.pool.setDesiredSize.mock.calls).toEqual([[0, undefined], [1, undefined]]);
  });
});
