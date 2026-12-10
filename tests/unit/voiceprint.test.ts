import type { MilvusClient } from '@zilliz/milvus2-sdk-node';
import { describe, expect, it, vi } from 'vitest';
import { loadVoiceprintConfig } from '../../src/config/voiceprint.js';
import { voiceprintConnection } from '../../src/integrations/voiceprint/connection.js';
import { MilvusVoiceprints } from '../../src/integrations/voiceprint/store.js';
import { speakerClips } from '../../src/modules/voiceprint/audio-clips.js';

describe('voiceprint configuration and ASR clips', () => {
  it('uses a TLS Zilliz token and defaults the voiceprint target to default.speaker_voiceprint', () => {
    const env = { VOICEPRINT_BASE_URL: 'http://voiceprint:8000/', VOICEPRINT_API_TOKEN: 'fixture',
      VOICEPRINT_THRESHOLD: '0.6', VOICEPRINT_MARGIN: '0.1', MILVUS_DATABASE: 'knowledge',
      ZILLIZ_ENDPOINT: 'https://zilliz.example.test:19530', ZILLIZ_TOKEN: 'fixture-zilliz' };
    expect(loadVoiceprintConfig(env)).toMatchObject({
      target: { database: 'default', collection: 'speaker_voiceprint' },
      connection: { address: 'zilliz.example.test:19530', ssl: true, token: 'fixture-zilliz' },
      policy: { threshold: 0.6, margin: 0.1 }, asrEnabled: false,
    });
    expect(() => loadVoiceprintConfig({ ...env, ZILLIZ_ENDPOINT: 'http://zilliz.example.test' })).toThrow('ZILLIZ_ENDPOINT_OR_TOKEN');
    expect(() => loadVoiceprintConfig({ ...env, VOICEPRINT_THRESHOLD: '' })).toThrow('VOICEPRINT_THRESHOLD');
    const legacy = { MILVUS_ADDRESS: 'legacy.example.test:19530', MILVUS_USERNAME: 'fixture', MILVUS_PASSWORD: 'fixture' };
    expect(() => voiceprintConnection({ ...legacy, ZILLIZ_ENDPOINT: env.ZILLIZ_ENDPOINT })).toThrow('ZILLIZ_ENDPOINT_OR_TOKEN');
    expect(() => voiceprintConnection({ ...legacy, ZILLIZ_TOKEN: env.ZILLIZ_TOKEN })).toThrow('ZILLIZ_ENDPOINT_OR_TOKEN');
    expect(voiceprintConnection(legacy).address).toBe(legacy.MILVUS_ADDRESS);
    expect(loadVoiceprintConfig({ VOICEPRINT_BASE_URL: env.VOICEPRINT_BASE_URL }, 'worker')).toBeUndefined();
  });

  it('combines clean fragments from one speaker and avoids overlapping or out-of-bounds audio', () => {
    expect(speakerClips([
      { startMs: 7500, endMs: 13000, speakerId: 'second' },
      { startMs: 0, endMs: 2000, speakerId: 'first' },
      { startMs: 3000, endMs: 5500, speakerId: 'first' },
      { startMs: 5250, endMs: 6000, speakerId: 'second' },
      { startMs: 6000, endMs: 7500, speakerId: 'first' },
      { startMs: 13000, endMs: 22000, speakerId: 'second' },
    ], 18)).toEqual([
      { speakerId: 'first', windows: [{ startMs: 0, endMs: 2000 }, { startMs: 3000, endMs: 5250 }, { startMs: 6000, endMs: 7500 }] },
      // The 500 ms tail after the overlap joins with the longer segment in the same model clip.
      { speakerId: 'second', windows: [{ startMs: 5500, endMs: 6000 }, { startMs: 7500, endMs: 18000 }] },
    ]);
  });

  it('keeps both speakers when only a fraction of their intervals overlap', () => {
    expect(speakerClips([
      { speakerId: 'first', startMs: 0, endMs: 10_000 },
      { speakerId: 'second', startMs: 9500, endMs: 18_000 },
    ], 18)).toEqual([
      { speakerId: 'first', windows: [{ startMs: 0, endMs: 9500 }] },
      { speakerId: 'second', windows: [{ startMs: 10_000, endMs: 18_000 }] },
    ]);
  });

  it('sets a request-level deadline for Milvus upsert', async () => {
    const upsert = vi.fn(async () => ({ status: { error_code: 'Success' }, upsert_cnt: 1 }));
    const client = { connectPromise: Promise.resolve(), upsert } as unknown as MilvusClient;
    const store = new MilvusVoiceprints({ database: 'default', collection: 'speaker_voiceprint', indexType: 'AUTOINDEX' }, () => client);
    await store.put('user', 'template', { personId: 'person', modelId: 'fixture', vector: [1, ...Array<number>(191).fill(0)] },
      performance.now() + 1000);
    expect(upsert).toHaveBeenCalledWith(expect.objectContaining({ timeout: 8000 }));
  });
});
