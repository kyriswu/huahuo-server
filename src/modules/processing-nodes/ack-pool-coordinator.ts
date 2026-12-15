import type { FastifyBaseLogger } from 'fastify';
import type { PoolClient as PgPoolClient } from 'pg';
import {
  AckNodePoolError, type AckNodePool, type AckNodePoolSize, type AckNodePoolSnapshot,
} from '../../integrations/funasr-compute/ack-node-pool.js';
import type { AckComputeObservation } from './compute-status.js';
import type { AckNodePoolState, AckNodePoolStore, AckWorkload, AckWorkloadReadiness } from './ack-pool-store.js';

// A transport failure is ambiguous. Give an accepted change time to appear in Describe.
const operationVisibilityMs = 15_000;
type Counts = AckComputeObservation['counts'];
type Lifecycle = Omit<AckNodePoolState, keyof AckWorkloadReadiness>;
const cold: AckWorkloadReadiness = { readyAt: null, maxConcurrency: null, startupTimedOut: false };
const stopped: Lifecycle = { idleSince: null, startedAt: null, desiredOperation: null, operationAt: null, operationAccepted: false };

export interface AckPoolWorkload {
  name: AckWorkload;
  store: Pick<AckNodePoolStore, 'withLock' | 'read'> & { counts(client: PgPoolClient): Promise<Counts> };
  readCapacity(signal?: AbortSignal): Promise<number | null>;
  startupTimeoutMs: number;
  report?(observation: AckComputeObservation): Promise<void>;
}

interface ObservedWorkload {
  workload: AckPoolWorkload;
  readiness: AckWorkloadReadiness;
  counts: Counts;
}

function observe(workload: AckPoolWorkload, state: AckNodePoolState): ObservedWorkload {
  const { readyAt, maxConcurrency, startupTimedOut } = state;
  return { workload, readiness: { readyAt, maxConcurrency, startupTimedOut }, counts: { queued: 0, active: 0 } };
}

async function readDemand(workloads: ObservedWorkload[], client: PgPoolClient) {
  let busy = false;
  for (const item of workloads) {
    item.counts = await item.workload.store.counts(client);
    if (item.counts.queued || item.counts.active) busy = true;
  }
  return busy;
}

export class AckNodePoolCoordinator {
  private readonly previousQueues = new Map<AckPoolWorkload['name'], Counts & { loggedAt: number }>();
  private lastShutdownWarningAt = -Infinity;
  private observedAllocation: number | null = null;

  constructor(
    private readonly pool: AckNodePool,
    private readonly workloads: readonly [AckPoolWorkload, AckPoolWorkload?],
    private readonly config: {
      idleMs: number;
      eventPrefix?: string;
      shouldStart?(client: PgPoolClient, counts: Counts): Promise<boolean>;
      canStop?(client: PgPoolClient): Promise<boolean>;
      startRetryMs?: number;
    },
    private readonly logger?: Pick<FastifyBaseLogger, 'info' | 'warn'>,
    private readonly now = Date.now,
  ) {}

  private get eventPrefix() { return this.config.eventPrefix ?? (this.workloads[1] ? 'compute.ack' : `${this.workloads[0].name}.ack`); }

  private workloadEvent(workload: AckWorkload, suffix: string) {
    return `${this.config.eventPrefix ?? workload + '.ack'}.${suffix}`;
  }

  async collect(signal?: AbortSignal): Promise<void> {
    const [first, second] = this.workloads;
    await first.store.withLock(async (initial, save, client) => {
      signal?.throwIfAborted();
      let state: Lifecycle = initial;
      const primary = observe(first, initial);
      const peer = second && observe(second, await second.store.read(client));
      const workloads = peer ? [primary, peer] : [primary];
      const update = async (patch: Partial<Lifecycle> = {}) => {
        state = { ...state, ...patch };
        await save({ ...state, ...primary.readiness }, peer?.readiness);
      };

      let busy = await readDemand(workloads, client);
      for (const item of workloads) this.logQueue(item);
      if (busy && state.idleSince) await update({ idleSince: null });

      const resize = async (size: AckNodePoolSize) => {
        signal?.throwIfAborted();
        const requestedAt = new Date(this.now());
        for (const item of workloads) item.readiness = { ...cold };
        await update({ desiredOperation: size, operationAt: requestedAt, operationAccepted: false,
          ...(size === 1 ? { startedAt: state.startedAt ?? requestedAt } : {}) });
        try { await this.pool.setDesiredSize(size, signal); }
        catch (error) { this.logFailure(size === 1 ? 'scale_up' : 'scale_down', error, signal); return; }
        await update({ operationAccepted: true });
        this.logger?.info({ event: `${this.eventPrefix}.resize_requested`, desiredSize: size,
          requestedAt: requestedAt.getTime() }, 'ACK resize requested');
      };

      let observed: AckNodePoolSnapshot | null = null;
      const reconcile = async () => {
        try { observed = await this.pool.describe(signal); }
        catch (error) { this.logFailure('describe', error, signal); return; }
        const requestedAt = state.startedAt?.getTime();
        if (requestedAt !== undefined && observed.totalNodes === 1 && this.observedAllocation !== requestedAt
          && workloads.some(item => item.workload.name === 'document')) {
          this.observedAllocation = requestedAt;
          this.logger?.info({ event: `${this.eventPrefix}.node_allocated`, requestedAt,
            allocationMs: Math.max(0, this.now() - requestedAt) }, 'ACK first reported an allocated CPU node');
        }
        const settled = observed.state === 'active' && observed.totalNodes === observed.desiredSize;
        const unallocated = observed.state === 'active' && observed.desiredSize === 1 && observed.totalNodes === 0;
        if (unallocated && !state.startedAt) await update({ startedAt: new Date(this.now()) });
        const budgetMs = Math.max(operationVisibilityMs, ...workloads.map(item => item.workload.startupTimeoutMs));
        // An accepted control-plane request may ultimately leave a settled pool at the old size.
        // Persist an unconfirmed observation, then require a fresh Describe after the visibility
        // window. Admission stays closed across that interval and across Worker restarts.
        if ((settled || (unallocated && state.desiredOperation === 0))
          && state.operationAccepted && state.desiredOperation !== observed.desiredSize) {
          const elapsedMs = this.now() - state.operationAt!.getTime();
          if (elapsedMs >= budgetMs) {
            this.logger?.warn({ event: `${this.eventPrefix}.resize_failed`, code: 'ACK_RESIZE_NOT_CONVERGED',
              desiredSize: state.desiredOperation, observedSize: observed.desiredSize, elapsedMs },
            'ACK accepted resize but the pool settled at its previous size');
            await update({ operationAccepted: false, operationAt: new Date(this.now()) });
          }
        }
        const waitingForOperation = state.desiredOperation !== null && observed.desiredSize !== state.desiredOperation
          && (state.operationAccepted || this.now() - state.operationAt!.getTime() < operationVisibilityMs);
        if (!settled || waitingForOperation) {
          if (await this.refreshReadiness(workloads, state, false, signal)) await update();
          // An active pool can keep an expected size of one after allocation fails.
          // Withdraw the empty target after startup expires and current demand has cleared.
          if (unallocated && !waitingForOperation && this.now() - state.startedAt!.getTime() >= budgetMs
            && !await readDemand(workloads, client)
            && !await this.config.shouldStart?.(client, primary.counts)
            && (!this.config.canStop || await this.config.canStop(client))) await resize(0);
          this.checkShutdownTimeout(state, workloads);
          return;
        }
        // A failed elastic request leaves the primary available. Bound the frequency of new requests.
        if (observed.desiredSize === 0 && state.desiredOperation === 1 && this.config.startRetryMs
          && this.now() - state.operationAt!.getTime() < this.config.startRetryMs) return;
        if (state.desiredOperation !== null) await update({ desiredOperation: null, operationAt: null, operationAccepted: false });

        if (observed.desiredSize === 0) {
          if (state.startedAt || state.idleSince || workloads.some(item => item.readiness.readyAt || item.readiness.startupTimedOut)) {
            for (const item of workloads) item.readiness = { ...cold };
            await update(stopped);
            if (initial.startedAt && initial.desiredOperation !== 1) this.logger?.info({
              event: `${this.eventPrefix}.stopped`, runtimeMs: Math.max(0, this.now() - initial.startedAt.getTime()),
            }, 'ACK node pool reached zero');
          }
          // Work can arrive after the scale-down request and before the node disappears.
          busy = await readDemand(workloads, client);
          if (this.config.shouldStart ? await this.config.shouldStart(client, primary.counts) : busy) await resize(1);
          return;
        }

        if (!state.startedAt) await update({ startedAt: new Date(this.now()) });
        if (await this.refreshReadiness(workloads, state, true, signal)) await update();

        // Both workload queues are durable. Recheck them under the pool lock after all external I/O.
        busy = await readDemand(workloads, client);
        if (busy) {
          if (state.idleSince) await update({ idleSince: null });
          return;
        }
        if (!state.idleSince) await update({ idleSince: new Date(this.now()) });
        if (this.now() - state.idleSince!.getTime() >= this.config.idleMs
          && (!this.config.canStop || await this.config.canStop(client))) await resize(0);
      };
      await reconcile();
      if (!signal?.aborted) {
        for (const item of workloads) await item.workload.report?.({
          pool: observed, coordination: { ...state, ...item.readiness }, counts: item.counts, observedAt: this.now(),
        });
      }
    });
  }

  private async refreshReadiness(workloads: ObservedWorkload[], state: Lifecycle, probe: boolean, signal?: AbortSignal) {
    const changes = await Promise.all(workloads.map(async item => {
      const { workload, readiness } = item;
      let capacity: number | null = null;
      if (probe) {
        try { capacity = await workload.readCapacity(signal); }
        catch (error) { this.logFailure(`${workload.name}_readiness`, error, signal); }
        signal?.throwIfAborted();
      }
      const now = this.now();
      if (capacity !== null && Number.isSafeInteger(capacity) && capacity > 0) {
        if (readiness.maxConcurrency === capacity && readiness.readyAt) return false;
        if (!readiness.readyAt) this.logger?.info({
          event: this.workloadEvent(workload.name, 'ready'), maxConcurrency: capacity,
          requestedAt: state.startedAt!.getTime(), startupMs: Math.max(0, now - state.startedAt!.getTime()),
        }, 'ACK CPU readiness confirmed');
        item.readiness = { ...readiness, readyAt: readiness.readyAt ?? new Date(now), maxConcurrency: capacity };
        return true;
      }
      let timedOut = readiness.startupTimedOut;
      if (state.desiredOperation !== 0 && state.startedAt && !timedOut) {
        const elapsedMs = now - state.startedAt.getTime();
        if (elapsedMs >= workload.startupTimeoutMs) {
          timedOut = true;
          this.logger?.warn({ event: this.workloadEvent(workload.name, 'resize_failed'), code: `${workload.name.toUpperCase()}_ACK_STARTUP_TIMEOUT`, elapsedMs },
            'ACK CPU startup exceeded its readiness budget');
        }
      }
      if (!readiness.readyAt && readiness.maxConcurrency === null && timedOut === readiness.startupTimedOut) return false;
      item.readiness = { readyAt: null, maxConcurrency: null, startupTimedOut: timedOut };
      return true;
    }));
    return changes.some(Boolean);
  }

  private checkShutdownTimeout(state: Lifecycle, workloads: ObservedWorkload[]) {
    if (state.desiredOperation !== 0) return;
    const now = this.now();
    const elapsedMs = now - state.operationAt!.getTime();
    if (elapsedMs < Math.max(...workloads.map(item => item.workload.startupTimeoutMs)) || now - this.lastShutdownWarningAt < 60_000) return;
    this.lastShutdownWarningAt = now;
    const prefix = this.workloads[1] ? 'COMPUTE' : this.workloads[0].name.toUpperCase();
    this.logger?.warn({ event: `${this.eventPrefix}.resize_failed`, code: `${prefix}_ACK_SHUTDOWN_TIMEOUT`, elapsedMs },
      'ACK scale-down has not reached zero');
  }

  private logQueue({ workload, counts }: ObservedWorkload) {
    const now = this.now();
    const previous = this.previousQueues.get(workload.name);
    if (previous?.queued === counts.queued && previous.active === counts.active && now - previous.loggedAt < 60_000) return;
    this.previousQueues.set(workload.name, { ...counts, loggedAt: now });
    this.logger?.info({ event: this.workloadEvent(workload.name, 'queue'), ...counts }, 'ACK workload queue observed');
  }

  private logFailure(operation: string, error: unknown, signal?: AbortSignal) {
    if (signal?.aborted) return;
    const details = error instanceof AckNodePoolError
      ? { code: error.code, status: error.status, providerCode: error.providerCode, requestId: error.requestId }
      : { code: 'ACK_OPERATION_FAILED' };
    this.logger?.warn({ event: `${this.eventPrefix}.resize_failed`, operation, ...details }, 'ACK reconciliation failed');
  }
}
