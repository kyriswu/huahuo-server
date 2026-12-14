import { performance } from 'node:perf_hooks';
import { DomainError } from '../identity/store.js';
import { DOCUMENT_CANONICAL_MAX_BYTES } from '../../config/document-extraction.js';

export interface RagQueryLimits {
  active: number;
  perUserActive: number;
  queued: number;
  perUserQueued: number;
  deadlineMs: number;
  embeddingConcurrency: number;
  indexConcurrency: number;
  originConcurrency: number;
  originBytes: number;
  rerankConcurrency: number;
  previewConcurrency: number;
  assetFilterBytes: number;
}

export const defaultRagQueryLimits: Readonly<RagQueryLimits> = {
  active: 48, perUserActive: 32, queued: 32, perUserQueued: 8, deadlineMs: 8000,
  embeddingConcurrency: 12, indexConcurrency: 24, originConcurrency: 4, originBytes: DOCUMENT_CANONICAL_MAX_BYTES,
  rerankConcurrency: 8, previewConcurrency: 2, assetFilterBytes: 12 * 1024,
};
export const finalAuthorizationReserveMs = 150;
export const maxQueryImages = 64;
export const maxImageScanChars = 1024 * 1024;

export class OriginBudgetError extends Error {}
export class RagDeadlineError extends DomainError {
  constructor() { super(503, 'RAG_SEARCH_UNAVAILABLE'); }
}

export class RagRequestBudget {
  private readonly controller = new AbortController();
  private readonly pending = new Set<Promise<unknown>>();
  private readonly finalizers: Array<() => Promise<void>> = [];
  private readonly deadline: number;
  private readonly timer: ReturnType<typeof setTimeout>;
  readonly signal: AbortSignal;
  originLimited = false;
  imageLimited = false;
  originBytes = 0;

  constructor(started: number, limits: RagQueryLimits, disconnect: AbortSignal | undefined, shutdown: AbortSignal) {
    this.deadline = started + limits.deadlineMs;
    this.originLimit = limits.originBytes;
    this.signal = AbortSignal.any(disconnect ? [this.controller.signal, disconnect, shutdown] : [this.controller.signal, shutdown]);
    this.timer = setTimeout(() => this.cancel(new RagDeadlineError()), this.remainingMs());
  }
  private readonly originLimit: number;

  remainingMs() { return Math.max(0, Math.ceil(this.deadline - performance.now())); }
  remainingOriginBytes() { return Math.max(0, this.originLimit - this.originBytes); }
  spendOrigin(bytes: number) {
    this.originBytes += bytes;
    if (this.originBytes > this.originLimit) {
      this.originLimited = true;
      throw new OriginBudgetError('Query origin byte budget exhausted');
    }
  }
  check() {
    if (!this.remainingMs()) this.cancel(new RagDeadlineError());
    this.signal.throwIfAborted();
  }
  cancel(reason: unknown) { this.controller.abort(reason); }
  dispose() { clearTimeout(this.timer); }

  track<T>(work: Promise<T>): Promise<T> {
    this.pending.add(work);
    void work.finally(() => this.pending.delete(work)).catch(() => {});
    return work;
  }
  afterWork(operation: () => Promise<void>) { this.finalizers.push(operation); }
  async settled() {
    // Detaching the last embedding waiter can register its already issued
    // provider call while the tracked waiter itself is settling.
    while (this.pending.size) await Promise.allSettled(this.pending);
    await Promise.allSettled(this.finalizers.map(async operation => operation()));
  }
}
