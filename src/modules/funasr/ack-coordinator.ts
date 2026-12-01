import type { FastifyBaseLogger } from 'fastify';
import {
  AckNodePoolError, type AckNodePool, type AckNodePoolSize,
} from '../../integrations/funasr-compute/ack-node-pool.js';
import type { FunAsrNodePoolState, FunAsrNodePoolStore } from './node-pool-store.js';

// A transport failure is ambiguous. Give an accepted change time to appear in Describe.
const operationVisibilityMs = 15_000;

const stopped: FunAsrNodePoolState = {
  idleSince: null, startedAt: null, readyAt: null, maxConcurrency: null, desiredOperation: null, operationAt: null,
  startupTimedOut: false, operationAccepted: false,
};

export class FunAsrAckCoordinator {
  private previousQueue?: { queued: number; active: number; loggedAt: number };
  private lastShutdownWarningAt = -Infinity;

  constructor(
    private readonly store: Pick<FunAsrNodePoolStore, 'withLock' | 'counts'>,
    private readonly pool: AckNodePool,
    private readonly readCapacity: (signal?: AbortSignal) => Promise<number | null>,
    private readonly config: { idleMs: number; startupTimeoutMs: number },
    private readonly logger?: Pick<FastifyBaseLogger, 'info' | 'warn'>,
    private readonly now = Date.now,
  ) {}

  async collect(signal?: AbortSignal): Promise<void> {
    await this.store.withLock(async (initial, save, client) => {
      signal?.throwIfAborted();
      let state = initial;
      const update = async (patch: Partial<FunAsrNodePoolState>) => {
        state = { ...state, ...patch };
        await save(state);
      };
      const counts = await this.store.counts(client);
      this.logQueue(counts);
      if ((counts.queued || counts.active) && state.idleSince) await update({ idleSince: null });

      let observed;
      try { observed = await this.pool.describe(signal); }
      catch (error) { this.logFailure('describe', error, signal); return; }
      const settled = observed.state === 'active' && observed.totalNodes === observed.desiredSize;
      if (!settled) {
        if (state.readyAt || state.maxConcurrency !== null) await update({ readyAt: null, maxConcurrency: null });
        await this.reportTransitionTimeout(state, update);
        return;
      }

      if (state.desiredOperation !== null) {
        if (observed.desiredSize !== state.desiredOperation
          && (state.operationAccepted || this.now() - state.operationAt!.getTime() < operationVisibilityMs)) {
          await this.reportTransitionTimeout(state, update);
          return;
        }
        await update({ desiredOperation: null, operationAt: null, operationAccepted: false });
      }

      if (observed.desiredSize === 0) {
        if (state.startedAt || state.idleSince || state.maxConcurrency !== null) {
          await update(stopped);
          if (initial.startedAt && initial.desiredOperation !== 1) this.logger?.info({
            event: 'funasr.ack.stopped', runtimeMs: Math.max(0, this.now() - initial.startedAt.getTime()),
          }, 'FunASR ACK node pool reached zero');
        }
        // This also handles tasks persisted while a downscale was in flight.
        const latest = await this.store.counts(client);
        if (latest.queued || latest.active) await this.resize(1, state, update, signal);
        return;
      }

      if (!state.startedAt) await update({ startedAt: new Date(this.now()) });
      const maxConcurrency = await this.readCapacity(signal);
      if (maxConcurrency !== null) {
        if (!state.readyAt) {
          const readyAt = new Date(this.now());
          await update({ readyAt, maxConcurrency });
          this.logger?.info({
            event: 'funasr.ack.ready', maxConcurrency, startupMs: Math.max(0, readyAt.getTime() - state.startedAt!.getTime()),
          }, 'FunASR CPU readiness confirmed');
        } else if (maxConcurrency !== state.maxConcurrency) {
          await update({ maxConcurrency });
        }
      } else {
        if (state.readyAt || state.maxConcurrency !== null) await update({ readyAt: null, maxConcurrency: null });
        await this.reportTransitionTimeout(state, update);
      }

      // Re-read durable work after the network round trip before starting/acting on idle.
      const latest = await this.store.counts(client);
      if (latest.queued || latest.active) {
        if (state.idleSince) await update({ idleSince: null });
        return;
      }
      if (!state.idleSince) await update({ idleSince: new Date(this.now()) });
      if (this.now() - state.idleSince!.getTime() >= this.config.idleMs) await this.resize(0, state, update, signal);
    });
  }

  private async resize(size: AckNodePoolSize, state: FunAsrNodePoolState,
    update: (patch: Partial<FunAsrNodePoolState>) => Promise<void>, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const requestedAt = new Date(this.now());
    await update({ readyAt: null, maxConcurrency: null, desiredOperation: size, operationAt: requestedAt, operationAccepted: false,
      ...(size === 1 ? { startedAt: state.startedAt ?? requestedAt, startupTimedOut: false } : {}) });
    try {
      await this.pool.setDesiredSize(size, signal);
    } catch (error) { this.logFailure(size === 1 ? 'scale_up' : 'scale_down', error, signal); return; }
    await update({ operationAccepted: true });
    this.logger?.info({ event: 'funasr.ack.resize_requested', desiredSize: size }, 'FunASR ACK resize requested');
  }

  private async reportTransitionTimeout(state: FunAsrNodePoolState,
    update: (patch: Partial<FunAsrNodePoolState>) => Promise<void>) {
    if (state.desiredOperation === 0) {
      const now = this.now();
      const elapsedMs = now - state.operationAt!.getTime();
      if (elapsedMs >= this.config.startupTimeoutMs && now - this.lastShutdownWarningAt >= 60_000) {
        this.lastShutdownWarningAt = now;
        this.logger?.warn({ event: 'funasr.ack.resize_failed', code: 'FUNASR_ACK_SHUTDOWN_TIMEOUT', elapsedMs },
          'FunASR ACK scale-down has not reached zero');
      }
      return;
    }
    if (!state.startedAt || state.startupTimedOut) return;
    const elapsedMs = this.now() - state.startedAt.getTime();
    if (elapsedMs < this.config.startupTimeoutMs) return;
    await update({ startupTimedOut: true });
    this.logger?.warn({ event: 'funasr.ack.resize_failed', code: 'FUNASR_ACK_STARTUP_TIMEOUT', elapsedMs },
      'FunASR CPU startup exceeded its readiness budget');
  }

  private logQueue(counts: { queued: number; active: number }) {
    const now = this.now();
    const previous = this.previousQueue;
    if (previous?.queued === counts.queued && previous.active === counts.active && now - previous.loggedAt < 60_000) return;
    this.previousQueue = { ...counts, loggedAt: now };
    this.logger?.info({ event: 'funasr.ack.queue', ...counts }, 'FunASR queue observed');
  }

  private logFailure(operation: string, error: unknown, signal?: AbortSignal) {
    if (signal?.aborted) return;
    const details = error instanceof AckNodePoolError
      ? { code: error.code, status: error.status, providerCode: error.providerCode, requestId: error.requestId }
      : { code: 'FUNASR_ACK_OPERATION_FAILED' };
    this.logger?.warn({ event: 'funasr.ack.resize_failed', operation, ...details }, 'FunASR ACK reconciliation failed');
  }
}
