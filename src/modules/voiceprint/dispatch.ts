import { setTimeout as delay } from 'node:timers/promises';
import type { Attempt } from '../tasks/execution.js';
import type { TaskEngine } from '../tasks/engine.js';
import { claimVoiceprint } from './task-dispatch.js';

export interface VoiceprintCapabilities { enroll: boolean; match: boolean }

/** Poll only while a dispatch slot is free. The durable claim decides which task gets it. */
export class VoiceprintDispatch {
  private readonly stopped = new AbortController();
  private readonly active = new Set<Promise<void>>();
  private failureSince?: number;
  healthy() { return this.failureSince === undefined || Date.now() - this.failureSince < 15_000; }
  private readonly loop: Promise<void>;

  constructor(engine: TaskEngine, owner: string, concurrency: number, weight: number,
    run: (attempt: Attempt) => Promise<unknown>, reportError: () => void, capabilities: VoiceprintCapabilities) {
    this.loop = this.run(engine, owner, concurrency, weight, run, reportError, capabilities);
  }

  private async run(engine: TaskEngine, owner: string, concurrency: number, weight: number,
    run: (attempt: Attempt) => Promise<unknown>, reportError: () => void, capabilities: VoiceprintCapabilities) {
    const signal = this.stopped.signal;
    let idleDelay = 250;
    while (!signal.aborted) {
      try {
        if (this.active.size >= concurrency) {
          await Promise.race(this.active);
          continue;
        }
        const attempt = await claimVoiceprint(engine, owner, weight, concurrency, capabilities,signal);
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

  stop() { this.stopped.abort(); }

  async close() {
    this.stop();
    await this.loop;
    await Promise.all(this.active);
  }
}
