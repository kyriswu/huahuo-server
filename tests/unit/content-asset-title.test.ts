import { describe, expect, it } from 'vitest';
import { titleSource } from '../../src/modules/content-assets/title-generation.js';
import { generatedAssetTitle } from '../../src/modules/content-assets/title-jobs.js';

describe('asset title input and model output', () => {
  it('removes image references and URLs and bounds Unicode text', () => {
    expect(titleSource('![封面](https://example.com/a.jpg)')).toBe('');
    expect(titleSource('<KBIMAGE uuid="00000000-0000-4000-8000-000000000001" />')).toBe('');
    expect(titleSource('# 会议\n\n讨论新品上线 https://example.com/private')).toBe('会议\n讨论新品上线');
    expect(JSON.stringify(titleSource('字'.repeat(11_999)+'😀')).length).toBeLessThanOrEqual(8_000);
    expect(JSON.stringify(titleSource('"\\\t'.repeat(8_000)+'字')).length).toBeLessThanOrEqual(8_000);
    expect(titleSource('字'.repeat(7_999)+'😀')).not.toMatch(/\p{Surrogate}/u);
  });
  it('bounds JSON-escaped input for existing task input storage', () => {
    expect(JSON.stringify(titleSource('字 "目录\\文件"\n'.repeat(4000))).length).toBeLessThanOrEqual(8000);
  });
  it('rejects explanations, markup and oversized model responses', () => {
    expect(generatedAssetTitle('  新品上线计划  ')).toBe('新品上线计划');
    for (const text of ['', '标题\n解释', '<script>标题</script>', '# 标题', '字'.repeat(81), 'https://example.com'])
      expect(() => generatedAssetTitle(text)).toThrow();
  });
});
