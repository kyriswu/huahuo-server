const MiB = 1024 * 1024;

// Normalise to the 64 vCPU, four-lane ACK benchmark. An 8-page PDF has
// proportionately more fixed overhead than the 24-page sustained sample.
export function estimateDocumentSeconds(sizeBytes?: number | null, pages?: number): number {
  if (pages && Number.isSafeInteger(pages) && pages > 0) {
    const short = 8 * 4 * 60 / 86.87, long = 24 * 4 * 60 / 116.995;
    // Interpolate between samples so a ninth page cannot reduce the estimate.
    const seconds = pages <= 8 ? short * pages / 8 : pages < 24
      ? short + (pages - 8) * (long - short) / 16 : long * Math.min(pages, 1000) / 24;
    return Math.max(5, Math.ceil(seconds));
  }
  if (!sizeBytes || !Number.isSafeInteger(sizeBytes) || sizeBytes < 0) return 60;
  if (sizeBytes <= MiB) return 30;
  return sizeBytes <= 10 * MiB ? 60 : 120;
}

// Docling starts 4/6/8 workers at 32/48/64 vCPU. Interpolate only the
// unmeasured middle tier. Unrecognised readiness keeps the base estimate.
export function documentTimeFactor(workers?: number) {
  const ppm = workers === 4 ? 65.768 : workers === 6 ? (65.768 + 116.995) / 2 : 116.995;
  return 116.995 / ppm;
}

/** Simulate assigning the existing queue in order to the first available lane. */
function lastStartMs(queueMs: readonly number[], slotsMs: number[], factors?: readonly number[]): number {
  let last = 0;
  for (const duration of queueMs) {
    let lane = 0;
    for (let i = 1; i < slotsMs.length; i++) {
      if (slotsMs[i]! < slotsMs[lane]!) lane = i;
    }
    last = slotsMs[lane]!;
    slotsMs[lane] = last + duration * (factors?.[lane] ?? 1);
  }
  return last;
}

export function elasticNodeDecision(input: {
  queueMs: readonly number[];
  currentSlotsMs: readonly number[];
  timeFactors?: readonly number[];
  concurrency: number;
  startupEstimateMs: number;
  minimumSavingsMs: number;
  // Time the oldest waiting document has spent behind the ready, full pool.
  oldestWaitMs: number;
}) {
  const withoutNodeMs = lastStartMs(input.queueMs, [...input.currentSlotsMs], input.timeFactors);
  const withNodeMs = lastStartMs(input.queueMs, [
    ...input.currentSlotsMs, ...Array<number>(input.concurrency).fill(input.startupEstimateMs),
  ], input.timeFactors);
  const savingsMs = withoutNodeMs - withNodeMs;
  const waited = input.oldestWaitMs >= input.startupEstimateMs;
  return {
    scale: input.queueMs.length > 0 && (savingsMs >= input.minimumSavingsMs || waited),
    withoutNodeMs, withNodeMs, savingsMs, waited,
  };
}
