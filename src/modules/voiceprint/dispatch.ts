import { setTimeout as delay } from 'node:timers/promises';
import type { Attempt } from '../tasks/execution.js';
import type { TaskEngine } from '../tasks/engine.js';
import { claimVoiceprint } from './task-dispatch.js';

export interface VoiceprintCapabilities { enroll: boolean; match: boolean }

/** Poll only while a dispatch slot is free. The durable claim decides which task gets it. */
export class VoiceprintDispatch {
  private readonly stopped = new AbortController();
  private readonly active = new Set<Promise<void>>();
  private wake?: () => void;
  private failureSince?: number;
  healthy() { return this.failureSince === undefined || Date.now() - this.failureSince < 15_000; }
  private readonly loop: Promise<void>;

  constructor(engine: TaskEngine, owner: string, private concurrency: number, weight: number,
    run: (attempt: Attempt) => Promise<unknown>, reportError: () => void, capabilities: VoiceprintCapabilities) {
    this.loop = this.run(engine, owner, weight, run, reportError, capabilities);
  }

  updateConcurrency(concurrency: number) {
    if (concurrency === this.concurrency) return;
    this.concurrency = concurrency;
    this.wake?.();
  }

  private async run(engine: TaskEngine, owner: string, weight: number,
    run: (attempt: Attempt) => Promise<unknown>, reportError: () => void, capabilities: VoiceprintCapabilities) {
    const signal = this.stopped.signal;
    let idleDelay = 250;
    while (!signal.aborted) {
      try {
        if (this.active.size >= this.concurrency) {
          const changed = new Promise<void>(resolve => { this.wake = resolve; });
          try { await Promise.race([...this.active, changed]); }
          finally { this.wake = undefined; }
          continue;
        }
        const attempt = await claimVoiceprint(engine, owner, weight, this.concurrency, capabilities,signal);
        this.failureSince = undefined;
        if (attempt) {
          idleDelay = 250;
          const job = run(attempt).then(() => undefined).catch(reportError).finally(() => this.active.delete(job));
          this.active.add(job);
          continue;
        }
      } catch {
        if(signal.aborted)break;
        this.failureSince ??= Date.now();
        reportError();
      }
      await delay(idleDelay + Math.floor(Math.random() * 50), undefined, { signal, ref: false }).catch(() => undefined);
      idleDelay = Math.min(1000, idleDelay + 100);
    }
  }

  stop() { this.stopped.abort(); this.wake?.(); }

  async close() {
    this.stop();
    await this.loop;
    await Promise.all(this.active);
  }
}
