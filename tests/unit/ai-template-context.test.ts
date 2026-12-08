import { afterEach, describe, expect, it, vi } from 'vitest';

import { validateCatalog, validateConstants, type Template } from '../../src/modules/ai-templates/model.js';
import { renderPrompt } from '../../src/modules/ai-templates/prompt-variables.js';

const template = (prompt: string): Template => ({
  itemKey: 'polish', kind: 'template', parentKey: null, title: '润色',
  description: '', icon: '', enabled: true, prompt,
});
afterEach(() => vi.useRealTimers());

describe('template context', () => {
  it('resolves currentTime from the server clock instead of caller variables', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-08T07:30:00.000Z'));
    expect(renderPrompt('editor_polish', template('现在是 {{currentTime}}'), '',
      { currentTime: 'forged' }, 12000)).toBe('现在是 2026-12-08T07:30:00.000Z');
  });

  it('expands named constants and their system variables', () => {
    expect(renderPrompt('editor_polish', template('{{规则}}\n{{读者}}'), '', { 规则: 'forged', 读者: '作者' }, 12000, {
      constants: [{ name: '规则', value: '任务：{{templateTitle}}；时间：{{currentTime}}' }],
      now: new Date('2026-12-08T07:30:00.000Z'),
    })).toBe('任务：润色；时间：2026-12-08T07:30:00.000Z\n作者');
  });

  it('supports nested constants without expanding caller text as instructions', () => {
    expect(renderPrompt('editor_polish', template('{{外层}} {{读者}}'), '', { 读者: '{{templateTitle}}' }, 12000, {
      constants: [{ name: '外层', value: '采用{{内层}}' }, { name: '内层', value: '最小必要修改' }],
    })).toBe('采用最小必要修改 {{templateTitle}}');
  });

  it('trims only the complete expansion before applying its size limit', () => {
    expect(renderPrompt('editor_polish', template('{{空白}}{{规则}}{{空白}}'), '', { 空白: ' '.repeat(10_000) }, 2, {
      constants: [{ name: '规则', value: ' 好 ' }],
    })).toBe('好');
    expect(renderPrompt('editor_polish', template('甲{{空白}}乙'), '', { 空白: ' '.repeat(10_000) }, 2)).toBeUndefined();
    expect(renderPrompt('editor_polish', template('甲{{规则}}乙'), '', {}, 4, {
      constants: [{ name: '规则', value: ' 好' }],
    })).toBe('甲 好乙');
  });

  it('rejects cycles and expansion beyond the prompt budget', () => {
    expect(renderPrompt('editor_polish', template('{{A}}'), '', {}, 12000, {
      constants: [{ name: 'A', value: '{{B}}' }, { name: 'B', value: '{{A}}' }],
    })).toBeUndefined();
    expect(renderPrompt('editor_polish', template('{{A}}{{A}}'), '', {}, 10, {
      constants: [{ name: 'A', value: '123456' }],
    })).toBeUndefined();
  });
});


describe('scene constant validation', () => {
  const validate = validateConstants;

  it('accepts old catalogs and named constants containing system variables', () => {
    expect(() => validateCatalog({ title: '场景', displayLimit: 10, items: [] }, false)).not.toThrow();
    expect(() => validate([{ name: '规则', value: '{{currentTime}} {{细则}}' },
      { name: '细则', value: '按{{templateTitle}}润色' }])).not.toThrow();
  });

  it.each([
    [{ name: '规则', value: 'a' }, { name: '规则', value: 'b' }],
    [{ name: 'currentTime', value: 'forged' }],
    [{ name: 'templateTitle', value: 'forged' }],
    [{ name: 'sourceTitle', value: 'forged' }],
    [{ name: ' 规则', value: 'a' }],
    [{ name: '不 合法', value: 'a' }],
    [{ name: '{{规则}}', value: 'a' }],
    [{ name: '规则', value: '{{规则}}' }],
    [{ name: '甲', value: '{{乙}}' }, { name: '乙', value: '{{甲}}' }],
    Array.from({ length: 9 }, (_, i) => ({ name: 'k' + i, value: i === 8 ? '末尾' : '{{k' + (i + 1) + '}}' })),
  ])('rejects ambiguous names, reserved names, cycles and excessive nesting: %j', (...constants) => {
    expect(() => validate(constants)).toThrow('AI_TEMPLATE_CONSTANTS_INVALID');
  });
});
