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
      ...defaults, queueMs: [30_000, 30_000, 30_000, 30_000], currentSlotsMs: [50_000, 50_000],
    })).toMatchObject({ scale: false, withoutNodeMs: 80_000, savingsMs: 0 });
  });

  it('requests another node when it can shorten the wait after allocation and warmup', () => {
    expect(elasticNodeDecision({
      ...defaults, queueMs: Array<number>(8).fill(60_000), currentSlotsMs: [60_000, 60_000],
    })).toMatchObject({ scale: true, withoutNodeMs: 240_000, withNodeMs: 180_000, savingsMs: 60_000 });
  });

  it('can react to real wait when documents took longer than their estimates', () => {
    expect(elasticNodeDecision({
      ...defaults, queueMs: [30_000], currentSlotsMs: [2000, 2000], oldestWaitMs: 180_000,
    })).toMatchObject({ scale: true, waited: true });
    expect(elasticNodeDecision({
      ...defaults, queueMs: [], currentSlotsMs: [2000, 2000], oldestWaitMs: 180_000,
    })).toMatchObject({ scale: false });
  });

  it('takes every existing slot into account before requesting a fifth node', () => {
    const currentSlotsMs = Array<number>(8).fill(60_000);
    expect(elasticNodeDecision({
      ...defaults, currentSlotsMs, queueMs: Array<number>(8).fill(60_000),
    })).toMatchObject({ scale: false, savingsMs: 0 });
    expect(elasticNodeDecision({
      ...defaults, currentSlotsMs, queueMs: Array<number>(60).fill(60_000),
    })).toMatchObject({ scale: true, savingsMs: 60_000 });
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
    expect(loaded).toMatchObject({ startupEstimateMs: 180_000, minimumSavingsMs: 30_000, nodePoolId: 'np123456789', maxNodes: 2 });
    expect(new Set([loaded.queueId, ...loaded.endpoints.map(endpoint => endpoint.nodeId)]).size).toBe(3);
    const differentPool = loadDocumentAckConfig({ ...env, PROCESSING_NODE_DOCUMENT_ACK_POOL_ID: 'np987654321' })!;
    expect(differentPool.queueId).toBe(loaded.queueId);
    expect(differentPool.endpoints).toEqual(loaded.endpoints);
    for (const invalid of [first, first + ',http://docling.ns-applications.svc:8001', first + ',' + second + ',https://extra.test']) {
      expect(() => loadDocumentAckConfig({ ...env, PROCESSING_NODE_DOCUMENT_ACK_ENDPOINTS: invalid })).toThrow('ENDPOINTS');
    }
  });

  it('accepts up to five unique StatefulSet Pod DNS identities in the same pool', () => {
    const origins = Array.from({ length: 5 }, (_, index) =>
      `http://docling-cpu-${index}.docling-cpu-headless.ns-applications.svc.cluster.local:8000`);
    const env = {
      APP_ENV: 'test', PROCESSING_NODE_DOCUMENT_ACK_ENABLED: 'true',
      PROCESSING_NODE_DOCUMENT_ACK_REGION_ID: 'cn-beijing',
      PROCESSING_NODE_DOCUMENT_ACK_CLUSTER_ID: 'c123456789',
      PROCESSING_NODE_DOCUMENT_ACK_POOL_ID: 'np123456789',
      PROCESSING_NODE_DOCUMENT_ACK_ENDPOINTS: origins.join(','),
    };
    const loaded = loadDocumentAckConfig(env)!;
    expect(loaded.maxNodes).toBe(5);
    expect(loaded.endpoints.map(endpoint => endpoint.baseUrl)).toEqual(origins);
    expect(new Set([loaded.queueId, ...loaded.endpoints.map(endpoint => endpoint.nodeId)]).size).toBe(6);
    const shortened = loadDocumentAckConfig({ ...env,
      PROCESSING_NODE_DOCUMENT_ACK_ENDPOINTS: origins.map(url => url.replace('.cluster.local', '')).join(','),
    })!;
    expect(shortened.endpoints.map(endpoint => endpoint.nodeId)).toEqual(loaded.endpoints.map(endpoint => endpoint.nodeId));
    for (const invalid of [
      [...origins, 'http://docling-cpu-5.docling-cpu-headless.ns-applications.svc:8000'],
      [...origins.slice(0, 4), origins[0]!],
      [...origins.slice(0, 4), 'http://docling-cpu-4.docling-cpu-headless.ns-applications.example.com:8000'],
    ]) {
      expect(() => loadDocumentAckConfig({ ...env, PROCESSING_NODE_DOCUMENT_ACK_ENDPOINTS: invalid.join(',') })).toThrow('ENDPOINTS');
    }
  });
});
