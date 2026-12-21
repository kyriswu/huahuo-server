import type { FastifyBaseLogger } from 'fastify';
import type { PoolClient as PgPoolClient } from 'pg';
import {
  AckNodePoolError, type AckNodePool, type AckNodePoolMaxSize, type AckNodePoolSize, type AckNodePoolSnapshot,
} from '../../integrations/funasr-compute/ack-node-pool.js';
import { ackIdleMs, type AckComputeObservation } from './compute-status.js';
import type { AckNodePoolState, AckNodePoolStore, AckWorkload } from './ack-pool-store.js';

const operationVisibilityMs = 15_000;
const standbyDescribeMs = 30_000;
type Counts = AckComputeObservation['counts'];
const cold = { readyAt: null, maxConcurrency: null, startupTimedOut: false, documentReadiness: undefined };
const noOperation = { desiredOperation: null, operationAt: null, operationAccepted: false };

export interface AckPoolWorkload {
  name: AckWorkload;
  store: Pick<AckNodePoolStore, 'withLock'> & { counts(client: PgPoolClient): Promise<Counts> };
  readCapacity(signal?: AbortSignal): Promise<number | { slotsPerEndpoint: number; endpointIds: string[] } | null>;
  startupTimeoutMs: number;
  expansion?: {
    maxNodes: AckNodePoolMaxSize;
    retryMs: number;
    needed(client: PgPoolClient, state: AckNodePoolState, now: number, desiredNodes: AckNodePoolSize): Promise<boolean>;
  };
  report?(observation: AckComputeObservation): Promise<void>;
}

export class AckNodePoolCoordinator {
  private previousQueue?: Counts & { loggedAt: number };
  private lastShutdownWarningAt = -Infinity;
  private observedAllocation: number | null = null;
  private standbyObservedAt?: number;

  constructor(
    private readonly pool: AckNodePool,
    private readonly workload: AckPoolWorkload,
    private readonly config: { idleMs: number },
    private readonly logger?: Pick<FastifyBaseLogger, 'info' | 'warn'>,
    private readonly now = Date.now,
  ) {}

  private get eventPrefix() { return `${this.workload.name}.ack`; }

  async collect(signal?: AbortSignal, relatedComputeActive = false): Promise<void> {
    const { store, startupTimeoutMs, expansion } = this.workload;
    await store.withLock(async (initial, save, client) => {
      signal?.throwIfAborted();
      let state = initial;
      const update = async (patch: Partial<AckNodePoolState>) => {
        state = { ...state, ...patch };
        await save(state);
      };
      let counts = await store.counts(client);
      const busy = () => counts.queued > 0 || counts.active > 0;
      this.logQueue(counts);
      if (busy() && state.idleSince) await update({ idleSince: null });

      // Keep checking durable demand on every collector tick. Only a confirmed
      // zero-sized pool with no pending operation can reuse its last observation.
      const standby = () => !relatedComputeActive && !busy() && state.startedAt === null && state.idleSince === null
        && state.readyAt === null && state.maxConcurrency === null && !state.startupTimedOut
        && state.desiredOperation === null && state.operationAt === null && !state.operationAccepted && !state.documentReadiness;
      if (standby() && this.standbyObservedAt !== undefined) {
        const age = this.now() - this.standbyObservedAt;
        if (age >= 0 && age < standbyDescribeMs) return;
      }
      this.standbyObservedAt = undefined;

      const resize = async (size: AckNodePoolSize) => {
        signal?.throwIfAborted();
        const requestedAt = new Date(this.now());
        // Expanding the pool leaves the existing ready endpoints admissible.
        await update({ ...(size > 1 ? {} : cold), desiredOperation: size, operationAt: requestedAt,
          operationAccepted: false, ...(size > 0 ? { startedAt: state.startedAt ?? requestedAt } : {}) });
        try { await this.pool.setDesiredSize(size, signal); }
        catch (error) { this.logFailure(size === 0 ? 'scale_down' : 'scale_up', error, signal); return; }
        await update({ operationAccepted: true });
        this.logger?.info({ event: `${this.eventPrefix}.resize_requested`, desiredSize: size,
          requestedAt: requestedAt.getTime() }, 'ACK resize requested');
      };

      let observed: AckNodePoolSnapshot | null = null;
      const reconcile = async () => {
        try { observed = await this.pool.describe(signal); }
        catch (error) { this.logFailure('describe', error, signal); return; }
        signal?.throwIfAborted();
        const { state: cloudState, desiredSize, totalNodes } = observed;
        const active = cloudState === 'active';
        const settled = active && desiredSize === totalNodes;
        const unallocated = active && desiredSize > 0 && totalNodes === 0;
        if ((desiredSize > 0 || totalNodes > 0) && !state.startedAt) await update({ startedAt: new Date(this.now()) });
        const requestedAt = state.startedAt?.getTime();
        if (expansion && totalNodes > 0 && requestedAt !== undefined && this.observedAllocation !== requestedAt) {
          this.observedAllocation = requestedAt;
          this.logger?.info({ event: `${this.eventPrefix}.node_allocated`, requestedAt,
            allocationMs: Math.max(0, this.now() - requestedAt) }, 'ACK first reported an allocated CPU node');
        }

        const operationMatches = state.desiredOperation === desiredSize;
        const budgetMs = Math.max(operationVisibilityMs, startupTimeoutMs);
        // A timeout is ambiguous. Require a new observation after the visibility window before retrying.
        if (active && !operationMatches && state.operationAccepted) {
          const elapsedMs = this.now() - state.operationAt!.getTime();
          if (elapsedMs >= budgetMs) {
            this.logger?.warn({ event: `${this.eventPrefix}.resize_failed`, code: 'ACK_RESIZE_NOT_CONVERGED',
              desiredSize: state.desiredOperation, observedSize: desiredSize, elapsedMs },
            'ACK accepted resize but the pool settled at its previous size');
            await update({ operationAccepted: false, operationAt: new Date(this.now()) });
          }
        }
        const waiting = state.desiredOperation !== null && !operationMatches
          && (state.operationAccepted || this.now() - state.operationAt!.getTime() < operationVisibilityMs);
        const waitingForExpansion = expansion && ((state.desiredOperation ?? 0) > 1 || desiredSize > 1);
        const partial = expansion && active && totalNodes > 0 && totalNodes < desiredSize;
        if (waiting || !settled && !partial) {
          // Document endpoint readiness is authoritative once a node is
          // allocated, even while ACK is reporting its creation operation.
          const canUseExisting = expansion && desiredSize > 0 && totalNodes > 0 && totalNodes <= desiredSize
            && state.desiredOperation !== 0 && (!waiting || waitingForExpansion);
          const observation = await this.readiness(state, canUseExisting ? totalNodes : 0, signal);
          if (observation) await update(observation);
          this.checkShutdownTimeout(state);
          if (unallocated && !waiting && this.now() - state.startedAt!.getTime() >= budgetMs) {
            counts = await store.counts(client);
            if (!busy()) await resize(0);
          }
          return;
        }

        const coolingDown = state.desiredOperation !== null && state.desiredOperation > 1 && !operationMatches
          && this.now() - state.operationAt!.getTime() < (expansion?.retryMs ?? 0);
        if (state.desiredOperation !== null && !coolingDown) await update(noOperation);
        if (settled && desiredSize === 0) {
          if (state.startedAt || state.idleSince || state.readyAt || state.startupTimedOut) {
            await update({ ...cold, startedAt: null, idleSince: null });
            if (initial.startedAt && initial.desiredOperation !== 1) this.logger?.info({
              event: `${this.eventPrefix}.stopped`, runtimeMs: Math.max(0, this.now() - initial.startedAt.getTime()),
            }, 'ACK node pool reached zero');
          }
          counts = await store.counts(client);
          if (busy()) await resize(1);
          else if (standby()) this.standbyObservedAt = this.now();
          return;
        }
        const observation = await this.readiness(state, totalNodes, signal);
        if (observation) await update(observation);

        // Work can arrive while we're reading cloud and endpoint state.
        counts = await store.counts(client);
        if (busy()) {
          if (state.idleSince) await update({ idleSince: null });
          if (expansion && settled && desiredSize < expansion.maxNodes && counts.queued && !coolingDown
            && await expansion.needed(client, state, this.now(), desiredSize)) {
            await resize((desiredSize + 1) as AckNodePoolSize);
          }
          return;
        }
        if (!state.idleSince) await update({ idleSince: new Date(this.now()) });
        if (this.now() - state.idleSince!.getTime() >= ackIdleMs(this.config.idleMs, totalNodes)) await resize(0);
      };
      await reconcile();
      if (!signal?.aborted) await this.workload.report?.({ pool: observed, coordination: state, counts, observedAt: this.now() });
    });
  }

  private async readiness(state: AckNodePoolState, nodes: number, signal?: AbortSignal): Promise<Partial<AckNodePoolState> | undefined> {
    let capacity: Awaited<ReturnType<AckPoolWorkload['readCapacity']>> = null;
    if (nodes > 0) {
      try { capacity = await this.workload.readCapacity(signal); }
      catch (error) { this.logFailure(`${this.workload.name}_readiness`, error, signal); }
      signal?.throwIfAborted();
    }
    const now = this.now();
    const endpoints = capacity && typeof capacity === 'object' ? capacity.endpointIds.slice(0, nodes) : undefined;
    const slots = typeof capacity === 'number' ? capacity : capacity && (endpoints?.length ?? 0) * capacity.slotsPerEndpoint;
    if (slots !== null && Number.isSafeInteger(slots) && slots > 0) {
      if (!endpoints && state.readyAt && state.maxConcurrency === slots) return;
      if (!state.readyAt) this.logger?.info({
        event: `${this.eventPrefix}.ready`, maxConcurrency: slots,
        requestedAt: state.startedAt!.getTime(), startupMs: Math.max(0, now - state.startedAt!.getTime()),
      }, 'ACK CPU readiness confirmed');
      return { readyAt: state.readyAt ?? new Date(now), maxConcurrency: slots, startupTimedOut: false,
        documentReadiness: endpoints ? { endpointIds: endpoints, observedAt: new Date(now) } : undefined };
    }

    const elapsedMs = now - (state.startedAt?.getTime() ?? now);
    const timedOut = state.desiredOperation !== 0 && !!state.startedAt
      && (state.startupTimedOut || elapsedMs >= this.workload.startupTimeoutMs);
    if (timedOut && !state.startupTimedOut) this.logger?.warn({
      event: `${this.eventPrefix}.resize_failed`, code: `${this.workload.name.toUpperCase()}_ACK_STARTUP_TIMEOUT`, elapsedMs,
    }, 'ACK CPU startup exceeded its readiness budget');
    if (!state.readyAt && state.maxConcurrency === null && !state.documentReadiness && timedOut === state.startupTimedOut) return;
    return { ...cold, startupTimedOut: timedOut };
  }

  private checkShutdownTimeout(state: AckNodePoolState) {
    if (state.desiredOperation !== 0) return;
    const now = this.now();
    const elapsedMs = now - state.operationAt!.getTime();
    if (elapsedMs < this.workload.startupTimeoutMs || now - this.lastShutdownWarningAt < 60_000) return;
    this.lastShutdownWarningAt = now;
    this.logger?.warn({ event: `${this.eventPrefix}.resize_failed`,
      code: `${this.workload.name.toUpperCase()}_ACK_SHUTDOWN_TIMEOUT`, elapsedMs },
    'ACK scale-down has not reached zero');
  }

  private logQueue(counts: Counts) {
    const now = this.now();
    const previous = this.previousQueue;
    if (previous?.queued === counts.queued && previous.active === counts.active && now - previous.loggedAt < 60_000) return;
    this.previousQueue = { ...counts, loggedAt: now };
    this.logger?.info({ event: `${this.eventPrefix}.queue`, ...counts }, 'ACK workload queue observed');
  }

  private logFailure(operation: string, error: unknown, signal?: AbortSignal) {
    if (signal?.aborted) return;
    const details = error instanceof AckNodePoolError
      ? { code: error.code, status: error.status, providerCode: error.providerCode, requestId: error.requestId }
      : { code: 'ACK_OPERATION_FAILED' };
    this.logger?.warn({ event: `${this.eventPrefix}.resize_failed`, operation, ...details }, 'ACK reconciliation failed');
  }
}
