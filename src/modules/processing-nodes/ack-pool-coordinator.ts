import type { FastifyBaseLogger } from 'fastify';
import type { PoolClient as PgPoolClient } from 'pg';
import {
  AckNodePoolError, type AckNodePool, type AckNodePoolMaxSize, type AckNodePoolSize, type AckNodePoolSnapshot, type AckPoolMember,
} from '../../integrations/funasr-compute/ack-node-pool.js';
import { ackIdleMs, type AckComputeObservation } from './compute-status.js';
import { documentBindingAdmissible, type AckNodePoolState, type AckNodePoolStore, type AckWorkload,
  type DocumentAckBinding } from './ack-pool-store.js';

const operationVisibilityMs = 15_000;
const standbyDescribeMs = 30_000;
type Counts = AckComputeObservation['counts'];
const cold = { readyAt: null, maxConcurrency: null, startupTimedOut: false, documentReadiness: undefined };
const noOperation = { desiredOperation: null, operationAt: null, operationAccepted: false, documentRemoval: undefined };

export interface AckPoolWorkload {
  name: AckWorkload;
  store: Pick<AckNodePoolStore, 'withLock'> & { counts(client: PgPoolClient): Promise<Counts> };
  readCapacity(signal?: AbortSignal, members?: readonly AckPoolMember[],
    previousBindings?: Readonly<Record<string, DocumentAckBinding>>): Promise<number | {
    slotsPerEndpoint: number; endpointIds: string[]; bindings?: Record<string, DocumentAckBinding>;
  } | null>;
  startupTimeoutMs: number;
  expansion?: {
    maxNodes: AckNodePoolMaxSize;
    retryMs: number;
    needed(client: PgPoolClient, state: AckNodePoolState, now: number, desiredNodes: AckNodePoolSize,
      members?: readonly AckPoolMember[]): Promise<boolean>;
  };
  scaleIn?: {
    idleInstances(client: PgPoolClient, now: number, members: readonly AckPoolMember[]): Promise<string[]>;
  };
  report?(observation: AckComputeObservation): Promise<void>;
}

export class AckNodePoolCoordinator {
  private previousQueue?: Counts & { loggedAt: number };
  private lastShutdownWarningAt = -Infinity;
  private observedAllocation: number | null = null;
  private standbyObservedAt?: number;
  private lastRemovalRejectedAt = -Infinity;

  constructor(
    private readonly pool: AckNodePool,
    private readonly workload: AckPoolWorkload,
    private readonly config: { idleMs: number },
    private readonly logger?: Pick<FastifyBaseLogger, 'info' | 'warn'>,
    private readonly now = Date.now,
  ) {}

  private get eventPrefix() { return `${this.workload.name}.ack`; }

  async collect(signal?: AbortSignal, relatedComputeActive = false): Promise<void> {
    const { store, startupTimeoutMs, expansion, scaleIn } = this.workload;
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
        await update({ ...(size > 1 ? { startupTimedOut: false } : cold), desiredOperation: size, operationAt: requestedAt,
          operationAccepted: false, ...(size > 0 ? { startedAt: state.startedAt ?? requestedAt } : {}) });
        try { await this.pool.setDesiredSize(size, signal); }
        catch (error) { this.logFailure(size === 0 ? 'scale_down' : 'scale_up', error, signal); return; }
        await update({ operationAccepted: true });
        this.logger?.info({ event: `${this.eventPrefix}.resize_requested`, desiredSize: size,
          requestedAt: requestedAt.getTime() }, 'ACK resize requested');
      };

      const remove = async (instanceIds: string[], firstRequest: boolean) => {
        signal?.throwIfAborted();
        try {
          await this.pool.removeNodes!(instanceIds, signal);
        } catch (error) {
          this.logFailure('remove_nodes', error, signal);
          // A definitive rejection of the initial call can reopen the admission gate.
          // A later rejection does not resolve an earlier ambiguous acceptance.
          if (firstRequest && error instanceof AckNodePoolError && error.code === 'FUNASR_ACK_API_FAILED'
            && [400, 401, 403, 404, 422].includes(error.status ?? 0)) {
            this.lastRemovalRejectedAt = this.now();
            await update(noOperation);
          }
          return;
        }
        await update({ operationAccepted: true });
        this.logger?.info({ event: `${this.eventPrefix}.remove_requested`, instanceIds,
          desiredSize: state.desiredOperation }, 'ACK targeted removal requested');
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
        let members: AckPoolMember[] | undefined;
        if ((scaleIn || this.workload.name === 'document') && this.pool.listNodes && (totalNodes > 0 || state.documentRemoval)) {
          try { members = await this.pool.listNodes(signal); }
          catch (error) { this.logFailure('list_nodes', error, signal); }
          signal?.throwIfAborted();
        }
        const membershipMatches = members !== undefined && members.length === totalNodes;
        const budgetMs = Math.max(operationVisibilityMs, startupTimeoutMs);
        if ((desiredSize > 0 || totalNodes > 0) && !state.startedAt) await update({ startedAt: new Date(this.now()) });
        const startupAt = this.startupWindowStart(state, observed, members);
        const requestedAt = state.startedAt?.getTime();
        if (expansion && totalNodes > 0 && requestedAt !== undefined && this.observedAllocation !== requestedAt) {
          this.observedAllocation = requestedAt;
          this.logger?.info({ event: `${this.eventPrefix}.node_allocated`, requestedAt,
            allocationMs: Math.max(0, this.now() - requestedAt) }, 'ACK first reported an allocated CPU node');
        }

        // A targeted removal is a separate intent. Never turn it into a generic
        // count reduction, even if ACK's first response or the Worker was lost.
        if (state.documentRemoval) {
          const targetIds = new Set(state.documentRemoval.map(target => target.instanceId));
          const remaining = members?.filter(member => targetIds.has(member.instanceId))
            .map(member => member.instanceId);
          if (settled && membershipMatches && !remaining?.length) {
            this.logger?.info({ event: `${this.eventPrefix}.remove_confirmed`, instanceIds: [...targetIds],
              desiredSize }, 'ACK targeted removal confirmed');
            await update(noOperation);
          } else {
            const observation = await this.readiness(state, totalNodes, startupAt, signal, members);
            if (observation) await update(observation);
            const elapsed = this.now() - state.operationAt!.getTime();
            if (this.pool.removeNodes && settled && membershipMatches && remaining?.length
              && elapsed >= (state.operationAccepted ? budgetMs : operationVisibilityMs)) {
              await update({ desiredOperation: (desiredSize - remaining.length) as AckNodePoolSize,
                operationAt: new Date(this.now()), operationAccepted: false });
              await remove(remaining, false);
            }
            return;
          }
        }

        const operationMatches = state.desiredOperation === desiredSize;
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
          const observation = await this.readiness(state, canUseExisting ? totalNodes : 0, startupAt, signal, members);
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
        // Keep the request time until ACK allocates the requested document members.
        const allocating = this.workload.name === 'document' && operationMatches && (state.desiredOperation ?? 0) > totalNodes;
        if (state.desiredOperation !== null && !coolingDown && !allocating) await update(noOperation);
        if (settled && desiredSize === 0) {
          if (state.startedAt || state.idleSince || state.readyAt || state.startupTimedOut) {
            await update({ ...cold, startedAt: null, idleSince: null });
            if (initial.startedAt && initial.desiredOperation !== 1) this.logger?.info({
              event: `${this.eventPrefix}.stopped`, runtimeMs: Math.max(0, this.now() - initial.startedAt.getTime()),
            }, 'ACK node pool reached zero');
          }
          counts = await store.counts(client);
          // An orphaned document callback consumes no new compute by itself.
          if (this.workload.name === 'document' ? counts.queued > 0 : busy()) await resize(1);
          else if (standby()) this.standbyObservedAt = this.now();
          return;
        }
        const observation = await this.readiness(state, totalNodes, startupAt, signal, members);
        if (observation) await update(observation);

        // Work can arrive while we're reading cloud and endpoint state.
        counts = await store.counts(client);
        if (busy()) {
          if (state.idleSince) await update({ idleSince: null });
          if (expansion && settled && desiredSize < expansion.maxNodes && counts.queued && !coolingDown
            && await expansion.needed(client, state, this.now(), desiredSize, membershipMatches ? members : undefined)) {
            await resize((desiredSize + 1) as AckNodePoolSize);
          } else if (scaleIn && this.pool.removeNodes && settled && membershipMatches && members
            && counts.queued === 0 && !coolingDown && this.now() - this.lastRemovalRejectedAt >= operationVisibilityMs) {
            const ids = await scaleIn.idleInstances(client, this.now(), members);
            const targets = members.filter(member => ids.includes(member.instanceId))
              .map(({ instanceId, nodeName }) => ({ instanceId, nodeName }));
            // Reservations share the pool lock. Demand may still arrive before
            // a reservation, so recheck the queue before committing the fence.
            if (targets.length) {
              counts = await store.counts(client);
              if (counts.queued === 0) {
                await update({ ...cold, documentRemoval: targets, desiredOperation: (desiredSize - targets.length) as AckNodePoolSize,
                  operationAt: new Date(this.now()), operationAccepted: false });
                await remove(targets.map(target => target.instanceId), true);
              }
            }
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

  private startupWindowStart(state: AckNodePoolState, pool: AckNodePoolSnapshot, members?: readonly AckPoolMember[]) {
    if (state.desiredOperation === 0 || state.documentRemoval) return undefined;
    const requestedAt = state.startedAt?.getTime();
    if (this.workload.name !== 'document' || !this.pool.listNodes) return requestedAt;
    if (pool.totalNodes === 0) return state.operationAt?.getTime() ?? requestedAt;
    // A pool-wide startup timeout means no allocated member has time left to
    // become ready. An old instance cannot exhaust a replacement's budget.
    if (!members || members.length !== pool.totalNodes) return undefined;
    const latestCreatedAt = Math.max(...members.map(member => member.createdAt));
    // Until the new instance is visible, use the current resize's request time.
    // A partially allocated pool without that observation cannot prove a timeout.
    if (Math.max(pool.desiredSize, state.desiredOperation ?? 0) > pool.totalNodes) {
      return state.operationAt ? Math.max(latestCreatedAt, state.operationAt.getTime()) : undefined;
    }
    return latestCreatedAt;
  }

  private async readiness(state: AckNodePoolState, nodes: number, startupAt: number | undefined, signal?: AbortSignal,
    members?: readonly AckPoolMember[]): Promise<Partial<AckNodePoolState> | undefined> {
    let capacity: Awaited<ReturnType<AckPoolWorkload['readCapacity']>> = null;
    if (nodes > 0) {
      try { capacity = await this.workload.readCapacity(signal, members, state.documentReadiness?.bindings); }
      catch (error) { this.logFailure(`${this.workload.name}_readiness`, error, signal); }
      signal?.throwIfAborted();
    }
    const now = this.now();
    const document = capacity && typeof capacity === 'object' ? capacity : undefined;
    const endpoints = document?.endpointIds.filter(id =>
      documentBindingAdmissible(document.bindings?.[id], state.documentRemoval)).slice(0, nodes);
    const bindings = document?.bindings && Object.fromEntries(Object.entries(document.bindings)
      .filter(([id]) => endpoints?.includes(id)));
    const slots = typeof capacity === 'number' ? capacity : capacity && (endpoints?.length ?? 0) * capacity.slotsPerEndpoint;
    if (slots !== null && Number.isSafeInteger(slots) && slots > 0) {
      if (!endpoints && state.readyAt && state.maxConcurrency === slots) return;
      if (!state.readyAt) {
        const instanceId = Object.values(bindings ?? {})[0]?.instanceId;
        const member = members?.find(candidate => candidate.instanceId === instanceId);
        const requestedAt = state.startedAt!.getTime();
        this.logger?.info({ event: `${this.eventPrefix}.ready`, maxConcurrency: slots, requestedAt,
          ...(member ? { instanceId: member.instanceId, createdAt: member.createdAt } : {}),
          startupMs: Math.max(0, now - (member?.createdAt ?? requestedAt)),
        }, 'ACK CPU readiness confirmed');
      }
      return { readyAt: state.readyAt ?? new Date(now), maxConcurrency: slots, startupTimedOut: false,
        documentReadiness: endpoints ? { endpointIds: endpoints, observedAt: new Date(now), ...(bindings ? { bindings } : {}) } : undefined };
    }

    const elapsedMs = Math.max(0, now - (startupAt ?? now));
    const timedOut = startupAt !== undefined && state.desiredOperation !== 0
      && (elapsedMs >= this.workload.startupTimeoutMs || this.workload.name !== 'document' && state.startupTimedOut);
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
