import { setTimeout as delay } from 'node:timers/promises';
import type { Attempt } from '../tasks/execution.js';
import type { TaskEngine } from '../tasks/engine.js';

/** Poll only while a dispatch slot is free. The durable claim decides which task gets it. */
export class VoiceprintDispatch {
  private readonly stopped = new AbortController();
  private readonly active = new Set<Promise<void>>();
  private readonly loop: Promise<void>;

  constructor(engine: TaskEngine, owner: string, concurrency: number, weight: number,
    run: (attempt: Attempt) => Promise<unknown>, reportError: () => void) {
    this.loop = this.run(engine, owner, concurrency, weight, run, reportError);
  }

  private async run(engine: TaskEngine, owner: string, concurrency: number, weight: number,
    run: (attempt: Attempt) => Promise<unknown>, reportError: () => void) {
    const signal = this.stopped.signal;
    while (!signal.aborted) {
      try {
        if (this.active.size >= concurrency) {
          await Promise.race(this.active);
          continue;
        }
        const attempt = await engine.claimVoiceprint(owner, weight);
        if (attempt) {
          const job = run(attempt).then(() => undefined).catch(reportError).finally(() => this.active.delete(job));
          this.active.add(job);
          continue;
        }
      } catch { reportError(); }
      await delay(250, undefined, { signal, ref: false }).catch(() => undefined);
    }
  }

  stop() { this.stopped.abort(); }

  async close() {
    this.stop();
    await this.loop;
    await Promise.all(this.active);
  }
}
