export class WorkQueueFullError extends Error {}

type Release = () => void;
interface Waiter {
  key: string;
  signal?: AbortSignal;
  resolve: (release: Release) => void;
  abort: () => void;
}

/** Oldest eligible waiter runs first. A single key cannot block other keys. */
export class WorkGate {
  private running = 0;
  private readonly byKey = new Map<string, number>();
  private readonly queue: Waiter[] = [];

  constructor(private active: number, private readonly queued: number,
    private readonly perKeyActive?: number, private readonly perKeyQueued = queued) {}

  private available(key: string) {
    return this.running < this.active && (this.byKey.get(key) ?? 0) < (this.perKeyActive ?? this.active);
  }

  private claim(key: string): Release {
    this.running++;
    this.byKey.set(key, (this.byKey.get(key) ?? 0) + 1);
    return () => {
      this.running--;
      const count = this.byKey.get(key)! - 1;
      if (count) this.byKey.set(key, count);
      else this.byKey.delete(key);
      this.resumeWaiting();
    };
  }

  resize(active: number) {
    if (active === this.active) return;
    this.active = active;
    this.resumeWaiting();
  }

  private resumeWaiting() {
    while (this.running < this.active) {
      const index = this.queue.findIndex(item => this.available(item.key));
      if (index < 0) break;
      const [item] = this.queue.splice(index, 1);
      item!.signal?.removeEventListener('abort', item!.abort);
      item!.resolve(this.claim(item!.key));
    }
  }

  async acquire(key: string, signal?: AbortSignal): Promise<Release> {
    signal?.throwIfAborted();
    if (this.available(key)) return this.claim(key);
    if (this.queue.length >= this.queued || this.queue.filter(item => item.key === key).length >= this.perKeyQueued) {
      throw new WorkQueueFullError('Work queue is full');
    }
    return new Promise((resolve, reject) => {
      const item: Waiter = { key, signal, resolve, abort: () => {
        this.queue.splice(this.queue.indexOf(item), 1);
        reject(signal?.reason);
      } };
      this.queue.push(item);
      signal?.addEventListener('abort', item.abort, { once: true });
    });
  }

  async run<T>(operation: () => Promise<T>, signal?: AbortSignal, key = ''): Promise<T> {
    const release = await this.acquire(key, signal);
    try {
      signal?.throwIfAborted();
      return await operation();
    } finally { release(); }
  }
}

/** End the wait on cancellation. The owner of the operation still tracks settlement. */
export async function waitForAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void work.catch(() => {});
    signal.throwIfAborted();
  }
  let abort!: () => void;
  const interrupted = new Promise<never>((_resolve, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
  });
  try { return await Promise.race([work, interrupted]); }
  finally { signal.removeEventListener('abort', abort); }
}

/** Report the first failure without losing track of sibling work already sent. */
export async function drainWork<T>(work: readonly Promise<T>[]): Promise<T[]> {
  return (await Promise.allSettled(work)).map(result=>{if(result.status==='rejected')throw result.reason;return result.value;});
}
