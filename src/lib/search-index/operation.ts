export const MAX_INDEX_OPERATION_TIMEOUT_MS = 600_000;

/** Bound the caller's wait and propagate cancellation through to the adapter. */
export async function runIndexOperation<T>(
  operation: (signal: AbortSignal) => Promise<T>, timeoutMs: number, timeoutError: Error, parent?: AbortSignal,
): Promise<T> {
  parent?.throwIfAborted();
  const timeout = new AbortController();
  const signal = parent ? AbortSignal.any([parent, timeout.signal]) : timeout.signal;
  let onAbort!: () => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  const timer = setTimeout(() => timeout.abort(timeoutError), timeoutMs);
  try {
    const result = await Promise.race([Promise.resolve().then(() => {
      signal.throwIfAborted();
      return operation(signal);
    }), aborted]);
    signal.throwIfAborted();
    return result;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
  }
}
