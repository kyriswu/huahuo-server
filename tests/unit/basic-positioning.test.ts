import { describe, expect, it } from 'vitest';
import { definition, snapshot, type Submission } from '../../src/modules/basic-positioning/questionnaire.js';
import { Value } from '@sinclair/typebox/value';
import { parseMarkdownReport } from '../../src/modules/basic-positioning/markdown-report.js';
import { resultSchema } from '../../src/modules/basic-positioning/result.js';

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

describe('positioning Markdown report', () => {
  const keys = ['intended_audience', 'content_direction', 'strengths', 'interests', 'reading', 'work_history', 'education_major'];
  const answers = ['职场新人', '工作沟通', '整理信息', '心理学', '没有', '产品运营', '新闻学'];
  const input = snapshot(definition({ branches: { business: [q('region')], no_business: keys.map(q) } }), {
    questionnaireVersion: 'v2', businessMode: 'no_business',
    answers: keys.map((questionId, i) => ({ questionId, answer: answers[i]! })).reverse(),
  });
  const markdown = [
    '## 你的基础资料', '- 擅长的领域：整理信息', '## 建议的目标受众', '刚入职的**年轻人**',
    '## 可以持续讲什么', '- 工作汇报', '- 会议记录', '- 跨部门沟通', '## 第一条，可以这样讲',
    '第一次周报：怎么写才清楚？', '今天我们用三个问题整理一份周报。',
  ].join('\n');
  it('keeps the whole report, the declared facts and the suggested audience distinct', () => {
    const report = parseMarkdownReport(markdown, input)!;
    expect(Value.Check(resultSchema, report)).toBe(true);
    expect(report.markdown).toBe(markdown);
    const field = (i: number) => ({ value: answers[i], sourceAnswerIds: ['a' + (i + 1)] });
    expect(report.facts).toEqual({
      industry: null, productsOrServices: [], customerRegions: [], servedAudiences: [],
      intendedAudiences: [field(0)], intendedContentDirections: [field(1)], strengths: [field(2)],
      interests: [field(3)], readingHabits: [field(4)], workHistory: [field(5)], educationMajor: field(6),
    });
    const sourceAnswerIds = input.answers.map(a => a.answerId);
    expect(report.recommendations).toEqual({
      targetAudiences: [{ value: '刚入职的年轻人', sourceAnswerIds }],
      contentDirections: ['工作汇报', '会议记录', '跨部门沟通'].map(value => ({ value, sourceAnswerIds })),
      firstTopic: { title: '第一次周报：怎么写才清楚？', angle: '今天我们用三个问题整理一份周报。', sourceAnswerIds },
    });
  });
  it('keeps CRLF and soft breaks intact and does not invent an opening for a standalone title', () => {
    const crlf = '\r\n' + markdown.replaceAll('\n', '\r\n') + '\r\n';
    expect(parseMarkdownReport(crlf, input)).toEqual({ ...parseMarkdownReport(markdown, input), markdown: crlf });
    const titleOnly = markdown.replace('\n今天我们用三个问题整理一份周报。', '');
    expect(parseMarkdownReport(titleOnly, input)?.recommendations.firstTopic).toBeNull();
  });
  it('rejects structured JSON even when all fields match the profile', () => {
    const { facts, recommendations } = parseMarkdownReport(markdown, input)!;
    expect(parseMarkdownReport(JSON.stringify({ facts, recommendations }), input)).toBeNull();
    expect(Value.Check(resultSchema, { facts, recommendations })).toBe(false);
  });
  it('rejects partial, reordered, duplicate, fenced and invalid reports', () => {
    for (const bad of [markdown.slice(0, markdown.lastIndexOf('##')), markdown.replace('- 擅长的领域：整理信息', ' '),
      markdown.replace('## 建议的目标受众', '## 可以持续讲什么'), markdown + '\n## 第一条，可以这样讲\n重复',
      markdown.replace('## 可以持续讲什么', '> ## 可以持续讲什么'), '~~~markdown\n' + markdown + '\n~~~',
      markdown.replace('## 你的基础资料', '# 你的基础资料'), '# 基础定位报告\n' + markdown,
      markdown.replace('## 可以持续讲什么', '## 你可以持续讲什么'), markdown + '\n## 还想问你一句\n问题',
      '说明\n' + markdown, markdown + '\0', markdown + '\ud800', markdown + '长'.repeat(10000)]) {
      expect(parseMarkdownReport(bad, input)).toBeNull();
    }
  });
});
