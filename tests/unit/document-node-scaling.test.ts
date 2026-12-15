import { describe, expect, it } from 'vitest';
import { elasticNodeDecision, estimateDocumentSeconds } from '../../src/modules/processing-nodes/document-node-scaling.js';

describe('document CPU node scaling', () => {
  const defaults = {
    concurrency: 2, startupEstimateMs: 180_000, minimumSavingsMs: 30_000, oldestWaitMs: 0,
  };

  it('estimates from available metadata, including legacy jobs without a size', () => {
    expect(estimateDocumentSeconds(30 * 1024 ** 2, 48)).toBe(53);
    expect(estimateDocumentSeconds(1024 ** 2)).toBe(30);
    expect(estimateDocumentSeconds(1024 ** 2 + 1)).toBe(60);
    expect(estimateDocumentSeconds(10 * 1024 ** 2 + 1)).toBe(120);
    expect(estimateDocumentSeconds()).toBe(60);
  });

  it('keeps a short spike on the primary even with a nonempty queue', () => {
    expect(elasticNodeDecision({
      ...defaults, queueMs: [30_000, 30_000, 30_000, 30_000], primarySlotsMs: [50_000, 50_000],
    })).toMatchObject({ scale: false, withoutNodeMs: 80_000, savingsMs: 0 });
  });

  it('requests another node when it can shorten the wait after allocation and warmup', () => {
    expect(elasticNodeDecision({
      ...defaults, queueMs: Array<number>(8).fill(60_000), primarySlotsMs: [60_000, 60_000],
    })).toMatchObject({ scale: true, withoutNodeMs: 240_000, withNodeMs: 180_000, savingsMs: 60_000 });
  });

  it('can react to real wait when documents took longer than their estimates', () => {
    expect(elasticNodeDecision({
      ...defaults, queueMs: [30_000], primarySlotsMs: [2000, 2000], oldestWaitMs: 180_000,
    })).toMatchObject({ scale: true, waited: true });
    expect(elasticNodeDecision({
      ...defaults, queueMs: [], primarySlotsMs: [2000, 2000], oldestWaitMs: 180_000,
    })).toMatchObject({ scale: false });
  });
});
