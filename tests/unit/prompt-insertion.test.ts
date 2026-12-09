import { describe, expect, it } from 'vitest';

import { insertPromptVariable } from '../../admin-ui/src/prompt-insertion.js';

describe('template variable insertion', () => {
  it('inserts in the middle and leaves the caret after the variable', () => {
    expect(insertPromptVariable('甲乙', 'currentTime', { start: 1, end: 1 }, 100)).toEqual({
      value: '甲{{currentTime}}乙', caret: 16,
    });
  });

  it('replaces the selection instead of appending or keeping the selected text', () => {
    expect(insertPromptVariable('开头旧规则结尾', '规则', { start: 2, end: 5 }, 100)).toEqual({
      value: '开头{{规则}}结尾', caret: 8,
    });
  });

  it('appends when the editor has not had a cursor position yet', () => {
    expect(insertPromptVariable('原文', '规则', undefined, 100)).toEqual({ value: '原文{{规则}}', caret: 8 });
  });

  it('preserves emoji around a UTF-16 textarea cursor position', () => {
    expect(insertPromptVariable('甲😀乙', 'x', { start: 3, end: 3 }, 100)).toEqual({
      value: '甲😀{{x}}乙', caret: 8,
    });
  });

  it('allows replacing selected text at the length limit and refuses an oversized insertion', () => {
    expect(insertPromptVariable('甲12345乙', 'x', { start: 1, end: 6 }, 7)).toEqual({ value: '甲{{x}}乙', caret: 6 });
    expect(insertPromptVariable('甲乙', 'x', { start: 1, end: 1 }, 6)).toBeUndefined();
  });

  it('clamps a remembered selection after the text becomes shorter', () => {
    expect(insertPromptVariable('短', 'x', { start: 50, end: 60 }, 100)).toEqual({ value: '短{{x}}', caret: 6 });
  });
});
