import { describe, expect, it } from 'vitest';
import { classify, definition, nextQuestion, saveAnswer, snapshot, type Draft } from '../../src/modules/basic-positioning/questionnaire.js';
import { parseResult } from '../../src/modules/basic-positioning/result.js';

const q = (id: string) => ({ id, text: id, required: true, maxLength: 100 });
const def = definition({ entry: q('intro'), branches: {
  business: [q('region'), q('product')],
  no_business: ['audience','direction','strength','interest','books','jobs','major'].map(q),
} });
const start: Draft = { questionnaireVersion: 'v1', businessMode: null, answers: [] };

describe('account questionnaire', () => {
  it.each([
    ['有业务', 'business'], ['我做室内设计，主要接旧房改造。', 'business'], ['我目前经营一家咖啡馆', 'business'],
    ['还没有', 'no_business'], ['我暂时没有业务，想开店。', 'no_business'], ['没有', 'no_business'],
    ['我想做设计', null], ['做自媒体算不算有业务？', null], ['我以前做过设计', null], ['不确定', null], ['我没有业务，但我朋友有业务', 'no_business'],
  ])('classifies %s conservatively', (text, expected) => {
    expect(classify(text!)).toBe(expected);
  });

  it('keeps each clarification, snapshots the seven questions in order and removes them on a switch', () => {
    let draft = saveAnswer(def, start, 'intro', '还在想');
    expect(() => snapshot(def, draft)).toThrow('INCOMPLETE');
    draft = saveAnswer(def, draft, 'intro', '不确定');
    draft = saveAnswer(def, draft, 'intro', '没有');
    for (const { id } of def.branches.no_business) {
      expect(nextQuestion(def, draft)?.id).toBe(id);
      draft = saveAnswer(def, draft, id, id + '回答');
    }
    expect(nextQuestion(def, draft)).toBeNull();
    const frozen = snapshot(def, draft);
    expect(frozen.answers).toHaveLength(10);
    expect(frozen.answers.slice(0, 3).map(x => x.answer)).toEqual(['还在想', '不确定', '没有']);
    expect(frozen.answers.at(-1)?.answerId).toBe('a10');
    const changed = saveAnswer(def, draft, 'intro', '有');
    expect(changed.answers).toHaveLength(1);
    expect(nextQuestion(def, changed)?.id).toBe('region');
    expect(() => snapshot(def, { ...changed, answers: frozen.answers })).toThrow('INCOMPLETE');
  });

  it('allows in-branch corrections, rejects invalid and out-of-order answers and duplicate question IDs', () => {
    expect(() => definition({ ...def, branches: { ...def.branches, business: [def.entry] } })).toThrow('UNAVAILABLE');
    for (const text of [' ', 'a'.repeat(101), '\u0000', '\ud800']) {
      expect(() => saveAnswer(def, start, 'intro', text)).toThrow('ANSWER_INVALID');
    }
    const draft = saveAnswer(def, start, 'intro', '有');
    expect(() => saveAnswer(def, draft, 'product', '服务')).toThrow('QUESTION_INVALID');
    const saved = saveAnswer(def, draft, 'region', '杭州');
    const edited = saveAnswer(def, saved, 'intro', '我做设计');
    expect(edited.answers[1]).toEqual(saved.answers[1]);
    expect(nextQuestion(def, edited)?.id).toBe('product');
    const pending = saveAnswer(def, edited, 'intro', '我有些不确定');
    const confirmed = saveAnswer(def, pending, 'intro', '有');
    expect(nextQuestion(def, confirmed)?.id).toBe('product');
    expect(confirmed.answers.at(-1)?.answer).toBe('杭州');
    expect(saveAnswer(def, pending, 'intro', '没有').answers.map(a => a.questionId)).toEqual(['intro', 'intro']);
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
