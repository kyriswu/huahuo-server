import { describe, expect, it } from 'vitest';
import { evidenceFragments } from '../../src/modules/asset-graph/fragments.js';

describe('asset graph evidence fragments', () => {
  it('prioritizes complete words while preserving the fragment limit and determinism', () => {
    const evidence = '早晨走进安静的房间，窗外枝叶被风吹动。桌面放着尚未拆封的信件，旁边散落几张旧车票。下午整理柜子，清理积尘，最后坐下来阅读和记录当天发生的事情。';
    const fragments = evidenceFragments(evidence);

    expect(fragments).toHaveLength(48);
    expect(fragments).toContain('阅读');
    expect(fragments).toContain('整理');
    expect(new Set(fragments).size).toBe(fragments.length);
    expect(fragments.every(fragment => evidence.includes(fragment))).toBe(true);
    expect(evidenceFragments(evidence)).toEqual(fragments);
  });

  it('retains short mixed-language evidence and its original normalization', () => {
    expect(new Set(evidenceFragments('ＡＢＣ Data，观察'))).toEqual(new Set(['abc', 'data', 'abc data', '观察']));
    expect(evidenceFragments('！')).toEqual([]);
  });
});
