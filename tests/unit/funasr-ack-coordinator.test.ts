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
  const tasks = { queued: 0, active: 0 };
  const snapshot: AckNodePoolSnapshot = { state: 'active', desiredSize: 0, totalNodes: 0, name: 'nodepool-cpu' };
  const pool = {
    describe: vi.fn(async () => ({ ...snapshot })),
    setDesiredSize: vi.fn(async (size: AckNodePoolSize) => {
      snapshot.desiredSize = size;
      snapshot.state = 'scaling';
    }),
  };
  const store: AckPoolWorkload['store'] = {
    async counts() { return { ...tasks }; },
    async withLock(operation) {
      if (locked) return false;
      locked = true;
      try {
        await operation({ ...state }, async next => { state = next; }, {} as pg.PoolClient);
      }
      finally { locked = false; }
      return true;
    },
  };
  const ready = vi.fn<() => Promise<number | null>>(async () => null);
  const logger = { info: vi.fn(), warn: vi.fn() };
  const report = vi.fn<(observation: AckComputeObservation) => Promise<void>>(async () => {});
  const workload: AckPoolWorkload = { name: 'funasr', store, readCapacity: ready, startupTimeoutMs, report };
  const coordinator = (override: Partial<AckPoolWorkload> = {}) =>
    new AckNodePoolCoordinator(pool, { ...workload, ...override }, { idleMs: 300_000 }, logger, () => now);
  return {
    tasks, snapshot, pool, ready, logger, coordinator, report, state: () => state,
    advance(ms: number) { now += ms; },
    finishResize() { snapshot.totalNodes = snapshot.desiredSize; snapshot.state = 'active'; },
  };
}

describe('FunASR ACK node pool coordination', () => {
  it.each(['funasr', 'document'] as const)('rechecks an idle %s pool every 30 seconds and checks new demand on the next tick', async name => {
    const f = fixture(60_000);
    const coordinator = f.coordinator({name});
    await coordinator.collect();
    expect(f.pool.describe).toHaveBeenCalledTimes(1);
    expect(f.report).toHaveBeenCalledTimes(1);
    for (let second = 1; second < 30; second++) {
      f.advance(1000);
      await coordinator.collect();
    }
    expect(f.pool.describe).toHaveBeenCalledTimes(1);
    expect(f.report).toHaveBeenCalledTimes(1);
    f.advance(1000);
    await coordinator.collect();
    expect(f.pool.describe).toHaveBeenCalledTimes(2);
    expect(f.pool.setDesiredSize).not.toHaveBeenCalled();
    f.advance(1000);
    f.tasks.queued = 1;
    await coordinator.collect();
    expect(f.pool.describe).toHaveBeenCalledTimes(3);
    expect(f.pool.setDesiredSize.mock.calls).toEqual([[1, undefined]]);
    f.finishResize();
    f.advance(1000);
    f.ready.mockResolvedValue(2);
    await coordinator.collect();
    expect(f.state().readyAt).toBeInstanceOf(Date);
    expect(f.pool.describe).toHaveBeenCalledTimes(4);
  });

  it('keeps observing ACK while related GPU work is active and can admit a newly available CPU slot', async () => {
    const f = fixture(60_000);
    const coordinator = f.coordinator();
    await coordinator.collect();
    f.advance(1000);
    f.snapshot.desiredSize = f.snapshot.totalNodes = 1;
    f.ready.mockResolvedValue(1);
    await coordinator.collect(undefined, true);
    expect(f.pool.describe).toHaveBeenCalledTimes(2);
    expect(f.state().readyAt).toBeInstanceOf(Date);
    expect(f.pool.setDesiredSize).not.toHaveBeenCalled();
  });

  it('refreshes a cold observation after a clock rollback, an unavailable describe or a resize by another coordinator', async () => {
    const f = fixture(60_000);
    const coordinator = f.coordinator();
    await coordinator.collect();
    f.advance(-1);
    await coordinator.collect();
    expect(f.pool.describe).toHaveBeenCalledTimes(2);
    f.advance(30_000);
    f.pool.describe.mockRejectedValueOnce(new Error('unavailable'));
    await coordinator.collect();
    expect(f.report.mock.lastCall![0].pool).toBeNull();
    f.advance(1000);
    await coordinator.collect();
    expect(f.pool.describe).toHaveBeenCalledTimes(4);
    f.tasks.queued = 1;
    await f.coordinator().collect();
    f.tasks.queued = 0;
    f.advance(1000);
    await coordinator.collect();
    expect(f.pool.describe).toHaveBeenCalledTimes(6);
    expect(f.state().desiredOperation).toBe(1);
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
    f.advance(30_000);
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

describe('Docling ACK pool with two endpoints', () => {
  it('admits a healthy first Docling endpoint before ACK finishes reporting node creation', async () => {
    const f = fixture(60_000);
    f.tasks.queued = 1;
    const readCapacity = vi.fn(async () => ({ slotsPerEndpoint: 2, endpointIds: ['available'] }));
    const coordinator = f.coordinator({
      name: 'document', readCapacity,
      expansion: { maxNodes: 2, retryMs: 180_000, needed: async () => false },
    });
    await coordinator.collect();
    expect(f.snapshot.state).toBe('scaling');
    expect(f.state().documentReadiness).toBeUndefined();
    f.snapshot.totalNodes = 1;
    await coordinator.collect();
    expect(f.state()).toMatchObject({ maxConcurrency: 2, documentReadiness: { endpointIds: ['available'] } });
    expect(f.pool.setDesiredSize.mock.calls).toEqual([[1, undefined]]);
  });
  it('keeps the first endpoint admitted when a request for the second node fails', async () => {
    const f = fixture(60_000);
    f.snapshot.desiredSize = f.snapshot.totalNodes = 1;
    f.tasks.queued = 5;
    const workload = {
      name: 'document' as const,
      readCapacity: async () => ({ slotsPerEndpoint: 2, endpointIds: ['available'] }),
      expansion: { maxNodes: 2 as const, retryMs: 180_000, needed: async () => true },
    };
    f.pool.setDesiredSize.mockRejectedValueOnce(new Error('no capacity'));
    await Promise.all([f.coordinator(workload).collect(), f.coordinator(workload).collect()]);
    expect(f.pool.setDesiredSize.mock.calls).toEqual([[2, undefined]]);
    expect(f.state()).toMatchObject({ desiredOperation: 2, operationAccepted: false, maxConcurrency: 2,
      documentReadiness: { endpointIds: ['available'] } });
    f.advance(179_999);
    await f.coordinator(workload).collect();
    expect(f.pool.setDesiredSize).toHaveBeenCalledTimes(1);
    f.advance(1);
    await f.coordinator(workload).collect();
    expect(f.pool.setDesiredSize.mock.calls).toEqual([[2, undefined], [2, undefined]]);
  });

  it('releases a partially allocated pool only when deliveries settle, then starts again for new work', async () => {
    const f = fixture(60_000);
    f.snapshot.desiredSize = 2;
    f.snapshot.totalNodes = 1;
    f.tasks.active = 1;
    const coordinator = f.coordinator({
      name: 'document',
      readCapacity: async () => ({ slotsPerEndpoint: 2, endpointIds: ['available'] }),
      expansion: { maxNodes: 2, retryMs: 180_000, needed: async () => false },
    });
    await coordinator.collect();
    expect(f.state()).toMatchObject({ maxConcurrency: 2, idleSince: null });
    f.advance(600_000);
    await coordinator.collect();
    expect(f.pool.setDesiredSize).not.toHaveBeenCalled();
    f.tasks.active = 0;
    await coordinator.collect();
    f.advance(300_000);
    await coordinator.collect();
    expect(f.pool.setDesiredSize.mock.calls).toEqual([[0, undefined]]);
    expect(f.state().documentReadiness).toBeUndefined();

    f.tasks.queued = 1;
    await coordinator.collect();
    expect(f.pool.setDesiredSize).toHaveBeenCalledTimes(1);
    f.finishResize();
    await coordinator.collect();
    expect(f.pool.setDesiredSize.mock.calls).toEqual([[0, undefined], [1, undefined]]);
  });
});

describe('Docling ACK pool with five Pod identities', () => {
  it('fences exact idle instances across an ambiguous removal and admits new work after read-back', async () => {
    const f = fixture(60_000);
    const members = ['a', 'b', 'c'].map(id => ({
      instanceId: `i-fixture${id}`, nodeName: id, createdAt: 0,
    }));
    const bindings = Object.fromEntries(members.map(member => [member.nodeName, {
      instanceId: member.instanceId, nodeName: member.nodeName, podUid: member.nodeName,
    }]));
    const removes = vi.fn<(targets: string[]) => Promise<void>>(async () => { throw Error('reply lost'); });
    Object.assign(f.pool, { listNodes: async () => [...members], removeNodes: removes });
    Object.assign(f.snapshot, { desiredSize: 3, totalNodes: 3 });
    f.tasks.active = 1;
    const shrink = vi.fn(async () => ['i-fixtureb', 'i-fixturec']);
    const workload: Partial<AckPoolWorkload> = {
      name: 'document',
      readCapacity: async () => ({ slotsPerEndpoint: 4, endpointIds: ['a', 'b', 'c'], bindings }),
      expansion: { maxNodes: 5, retryMs: 180_000, needed: async () => true },
      scaleIn: { idleInstances: shrink },
    };
    await f.coordinator(workload).collect();
    expect(removes).toHaveBeenCalledTimes(1);
    expect(removes.mock.calls[0]?.[0]).toEqual(['i-fixtureb', 'i-fixturec']);
    expect(f.state()).toMatchObject({ desiredOperation: 1, operationAccepted: false,
      documentRemoval: [{instanceId:'i-fixtureb',nodeName:'b'},{instanceId:'i-fixturec',nodeName:'c'}] });
    // Restart the controller, add demand, and simulate a partial acceptance.
    f.tasks.queued = 1;
    const restarted = f.coordinator(workload);
    // A reused node name is also fenced, even if a later observation maps
    // the name to a different instance ID.
    bindings.b!.instanceId = 'i-reused';
    f.advance(1000);
    await restarted.collect();
    expect(f.state().documentReadiness?.endpointIds).toEqual(['a']);
    expect(f.pool.setDesiredSize).not.toHaveBeenCalled();
    expect(removes).toHaveBeenCalledTimes(1);
    members.pop();
    Object.assign(f.snapshot, { desiredSize: 2, totalNodes: 2 });
    f.advance(15_000);
    await restarted.collect();
    expect(removes.mock.calls[1]?.[0]).toEqual(['i-fixtureb']);
    members.pop();
    Object.assign(f.snapshot, { desiredSize: 1, totalNodes: 1 });
    await restarted.collect();
    expect(f.state().documentRemoval).toBeUndefined();
    expect(f.pool.setDesiredSize.mock.calls).toEqual([[2, undefined]]);
  });

  it('expands one pool to five nodes while retaining existing slots and reclaims it after the last task', async () => {
    const f = fixture(60_000);
    const endpoints: string[] = [];
    const coordinator = f.coordinator({
      name: 'document',
      readCapacity: async () => ({ slotsPerEndpoint: 2, endpointIds: [...endpoints] }),
      expansion: { maxNodes: 5, retryMs: 180_000, needed: async () => true },
    });
    f.tasks.queued = 50;
    await coordinator.collect();
    expect(f.pool.setDesiredSize.mock.calls).toEqual([[1, undefined]]);
    for (let nodes = 1; nodes <= 5; nodes++) {
      f.finishResize();
      endpoints.push(`docling-pod-${nodes - 1}`);
      await coordinator.collect();
      expect(f.state().maxConcurrency).toBe(nodes * 2);
      expect(f.state().documentReadiness?.endpointIds).toEqual(endpoints);
      if (nodes < 5) {
        expect(f.pool.setDesiredSize.mock.lastCall).toEqual([nodes + 1, undefined]);
        await coordinator.collect();
        expect(f.state().maxConcurrency).toBe(nodes * 2);
      }
      expect(f.pool.setDesiredSize).toHaveBeenCalledTimes(Math.min(nodes + 1, 5));
    }
    expect(f.pool.setDesiredSize.mock.calls.map(([size]) => size)).toEqual([1, 2, 3, 4, 5]);
    f.tasks.queued = 0;
    f.tasks.active = 1;
    f.advance(600_000);
    await coordinator.collect();
    expect(f.pool.setDesiredSize).toHaveBeenCalledTimes(5);
    f.tasks.active = 0;
    await coordinator.collect();
    f.advance(59_999);
    await coordinator.collect();
    expect(f.pool.setDesiredSize).toHaveBeenCalledTimes(5);
    f.advance(1);
    await coordinator.collect();
    expect(f.pool.setDesiredSize.mock.calls.map(([size]) => size)).toEqual([1, 2, 3, 4, 5, 0]);
    expect(f.state().documentReadiness).toBeUndefined();
    f.finishResize();
    await coordinator.collect();
    expect(f.state()).toMatchObject({ startedAt: null, idleSince: null, desiredOperation: null });
  });
});
