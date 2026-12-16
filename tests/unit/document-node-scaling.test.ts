import { describe, expect, it } from 'vitest';
import { loadDocumentAckConfig } from '../../src/config/document-ack.js';
import { elasticNodeDecision, estimateDocumentSeconds } from '../../src/modules/processing-nodes/document-node-scaling.js';

describe('document CPU node scaling', () => {
  const defaults = {
    concurrency: 2, startupEstimateMs: 180_000, minimumSavingsMs: 30_000, oldestWaitMs: 0,
  };

  it('estimates from available metadata, including legacy jobs without a size', () => {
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

  it('uses one pool and two independent service identities', () => {
    const first = 'http://docling.ns-applications.svc.cluster.local:8000';
    const second = 'http://docling-elastic.ns-applications.svc:8000';
    const env = {
      APP_ENV: 'test', PROCESSING_NODE_DOCUMENT_ACK_ENABLED: 'true',
      PROCESSING_NODE_DOCUMENT_ACK_REGION_ID: 'cn-beijing',
      PROCESSING_NODE_DOCUMENT_ACK_CLUSTER_ID: 'c123456789',
      PROCESSING_NODE_DOCUMENT_ACK_POOL_ID: 'np123456789',
      PROCESSING_NODE_DOCUMENT_ACK_ENDPOINTS: first + ',' + second,
    };
    const loaded = loadDocumentAckConfig(env)!;
    expect(loaded).toMatchObject({ startupEstimateMs: 180_000, minimumSavingsMs: 30_000, nodePoolId: 'np123456789' });
    expect(new Set([loaded.queueId, ...loaded.endpoints.map(endpoint => endpoint.nodeId)]).size).toBe(3);
    const differentPool = loadDocumentAckConfig({ ...env, PROCESSING_NODE_DOCUMENT_ACK_POOL_ID: 'np987654321' })!;
    expect(differentPool.queueId).toBe(loaded.queueId);
    expect(differentPool.endpoints).toEqual(loaded.endpoints);
    for (const invalid of [first, first + ',http://docling.ns-applications.svc:8001', first + ',' + second + ',https://extra.test']) {
      expect(() => loadDocumentAckConfig({ ...env, PROCESSING_NODE_DOCUMENT_ACK_ENDPOINTS: invalid })).toThrow('ENDPOINTS');
    }
  });
});
