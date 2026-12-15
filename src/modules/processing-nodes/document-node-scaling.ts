const MiB = 1024 * 1024;

export function estimateDocumentSeconds(sizeBytes?: number | null, pageCount?: number | null): number {
  if (pageCount && Number.isSafeInteger(pageCount) && pageCount > 0) return 5 + pageCount;
  if (!sizeBytes || !Number.isSafeInteger(sizeBytes) || sizeBytes < 0) return 60;
  if (sizeBytes <= MiB) return 30;
  return sizeBytes <= 10 * MiB ? 60 : 120;
}

/** Simulate assigning the existing queue in order to the first available lane. */
function lastStartMs(queueMs: readonly number[], slotsMs: number[]): number {
  let last = 0;
  for (const duration of queueMs) {
    let lane = 0;
    for (let i = 1; i < slotsMs.length; i++) {
      if (slotsMs[i]! < slotsMs[lane]!) lane = i;
    }
    last = slotsMs[lane]!;
    slotsMs[lane] = last + duration;
  }
  return last;
}

export function elasticNodeDecision(input: {
  queueMs: readonly number[];
  primarySlotsMs: readonly number[];
  concurrency: number;
  startupEstimateMs: number;
  minimumSavingsMs: number;
  // Time the oldest waiting document has spent behind a ready, full primary.
  oldestWaitMs: number;
}) {
  const withoutNodeMs = lastStartMs(input.queueMs, [...input.primarySlotsMs]);
  const withNodeMs = lastStartMs(input.queueMs, [
    ...input.primarySlotsMs, ...Array<number>(input.concurrency).fill(input.startupEstimateMs),
  ]);
  const savingsMs = withoutNodeMs - withNodeMs;
  const waited = input.oldestWaitMs >= input.startupEstimateMs;
  return {
    scale: input.queueMs.length > 0 && (savingsMs >= input.minimumSavingsMs || waited),
    withoutNodeMs, withNodeMs, savingsMs, waited,
  };
}
