import { describe, expect, it } from 'vitest';
import { loadVoiceprintConfig } from '../../src/config/voiceprint.js';
import type { TemplateStore } from '../../src/integrations/voiceprint/store.js';
import { speakerClips } from '../../src/modules/voiceprint/audio-clips.js';
import { VoiceprintMatching } from '../../src/modules/voiceprint/matching.js';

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
      { speakerId: 'first', windows: [{ startMs: 0, endMs: 2000 }, { startMs: 6000, endMs: 7500 }] },
      { speakerId: 'second', windows: [{ startMs: 7500, endMs: 18000 }] },
    ]);
  });

  it('invalidates a match when a candidate is revoked, added or replaced during inference', async () => {
    const original = { personId: 'owner', modelId: 'fixed', vector: [1, 0] };
    let active = [original];
    const store: TemplateStore = { put: async () => {}, forget: async () => {}, candidates: async () => active };
    const matching = new VoiceprintMatching(store, {
      model: async () => 'fixed',
      embed: async () => ({ modelId: 'fixed', vector: [1, 0] }),
      recognize: async () => ({ status: 'matched', personId: 'owner', score: 0.9 }),
    }, { threshold: 0.6, margin: 0.1 });
    const roster = await matching.roster('first-account');
    expect(await matching.isCurrent('first-account', roster)).toBe(true);
    active = [];
    expect(await matching.isCurrent('first-account', roster)).toBe(false);
    active = [{ ...original, vector: [0, 1] }];
    expect(await matching.isCurrent('first-account', roster)).toBe(false);
    active = [original, { ...original, personId: 'added' }];
    expect(await matching.isCurrent('first-account', roster)).toBe(false);
  });
});
