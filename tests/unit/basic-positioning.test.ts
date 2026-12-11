import { describe, expect, it } from 'vitest';
import { definition, snapshot, type Submission } from '../../src/modules/basic-positioning/questionnaire.js';
import { parseResult } from '../../src/modules/basic-positioning/result.js';

const q = (id: string) => ({ id, title: id, description: '说明', placeholder: '例如：示例', required: true, maxLength: 100 });
const bank = definition({ branches: {
  business: [q('region'), q('product')], no_business: [q('audience'), { ...q('books'), required: false }],
} });
const input: Submission = { questionnaireVersion: 'v2', businessMode: 'business',
  answers: [{ questionId: 'product', answer: '  设计  ' }, { questionId: 'region', answer: '杭州' }] };

describe('complete positioning submission', () => {
  it('uses published titles and order and keeps the examples out of the snapshot', () => {
    expect(snapshot(bank, input).answers).toEqual([
      { questionId: 'region', answerId: 'a1', question: 'region', answer: '杭州' },
      { questionId: 'product', answerId: 'a2', question: 'product', answer: '设计' },
    ]);
  });
  it('keeps the selected branch, even with ambiguous text, and skips omitted optional answers', () => {
    const result = snapshot(bank, { ...input, businessMode: 'no_business', answers: [{ questionId: 'audience', answer: '还没想好' }] });
    expect(result.businessMode).toBe('no_business');
    expect(result.answers).toHaveLength(1);
  });
  it('rejects missing, duplicate or cross-branch answers and malformed question banks', () => {
    expect(() => snapshot(bank, { ...input, answers: [] })).toThrow('INCOMPLETE');
    for (const questionId of ['audience', 'region', 'business_intro', 'unknown']) {
      expect(() => snapshot(bank, { ...input, answers: [...input.answers, { questionId, answer: 'x' }] })).toThrow('QUESTION_INVALID');
    }
    expect(() => definition({ branches: { ...bank.branches, business: [q('x'), q('x')] } })).toThrow('UNAVAILABLE');
    expect(() => definition({ branches: { ...bank.branches, business: [{ ...q('x'), placeholder: '' }] } })).toThrow('UNAVAILABLE');
  });
  it.each(['  ', '\u0000', '\ud800', 'a'.repeat(101)])('rejects invalid text %s', answer => {
    expect(() => snapshot(bank, { ...input, answers: [input.answers[0]!, { questionId: 'region', answer }] })).toThrow();
  });
});

describe('positioning result v1', () => {
  const input = { questionnaireVersion: 'v1', businessMode: 'no_business' as const,
    answers: [{ answerId: 'a1', questionId: 'audience', question: '希望吸引谁', answer: '新手' }] };
  const item = { value: '新手', sourceAnswerIds: ['a1'] };
  const facts = { industry: null, productsOrServices: [], customerRegions: [], servedAudiences: [],
    intendedAudiences: [item], intendedContentDirections: [], strengths: [], interests: [], readingHabits: [],
    workHistory: [], educationMajor: null };
  const recommendations = { targetAudiences: [item], contentDirections: [], firstTopic: null };
  const valid = { facts, recommendations };
  it('keeps declared intent separate from suggestions and accepts empty fields', () => {
    expect(parseResult(JSON.stringify(valid), input)).toEqual(valid);
  });
  it('rejects missing fields, unknown fields, malformed text, empty values and invalid source references', () => {
    expect(parseResult('not json', input)).toBeNull();
    for (const invalid of [{ facts }, { ...valid, note: 'extra' }, { ...valid, facts: { ...facts, workHistory: null } },
      { facts, recommendations: { ...recommendations, firstTopic: { title: '主题', angle: '切入点', sourceAnswerIds: ['a2'] } } },
      ...[{ value: '  ' }, { value: '\u0000' }, { value: '\ud800' }, { sourceAnswerIds: [] },
        { sourceAnswerIds: ['a1','a1'] }, { sourceAnswerIds: ['a2'] }].map(change =>
        ({ ...valid, facts: { ...facts, industry: { ...item, ...change } } }))]) {
      expect(parseResult(JSON.stringify(invalid), input)).toBeNull();
    }
  });
});
